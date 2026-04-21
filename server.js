/**
 * Jira → GPT → GitHub Automation Server
 *
 * Setup:
 *   npm install express @octokit/rest openai dotenv
 *
 * ENV (.env):
 *   OPENAI_API_KEY=your-openai-key
 *   GITHUB_TOKEN=ghp_...
 *   GITHUB_OWNER=your-github-username
 *   GITHUB_REPO=your-repo-name
 *   GITHUB_BASE_BRANCH=main
 */

require("dotenv").config();
const express = require("express");
const { Octokit } = require("@octokit/rest");
const OpenAI = require("openai");

const app = express();
app.use(express.json());

const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ─── Helpers ────────────────────────────────────────────────────────────────

function slugify(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 50);
}

// 🔥 GPT Code Generator with retry
async function generateCode(ticketKey, title, description, retries = 2) {

  const prompt = `You are a senior software engineer. A PM has created a Jira ticket and you must implement it.\n\nTicket: ${ticketKey}\nTitle: ${title}\nDescription: ${description || "No description provided."}\n\nGenerate a JavaScript implementation. Return ONLY valid JSON in this exact shape:\n{\n  \"files\": [\n    {\n      \"path\": \"src/features/example.js\",\n      \"content\": \"// full file content here\"\n    },\n    {\n      \"path\": \"src/features/example.test.js\",\n      \"content\": \"// full test file content here\"\n    }\n  ],\n  \"summary\": \"One sentence describing what was implemented.\"\n}\n\nRules:\n- Use CommonJS (module.exports / require)\n- Write at least 2 files: feature + Jest tests\n- Add JSDoc comments\n- Production-ready but simple\n- NO explanations\n- NO markdown`;

  try {
    const response = await openai.chat.completions.create({
      model: "gpt-4-turbo", // Use the latest available GPT-4 model
      messages: [
        {
          role: "system",
          content: "You are a helpful assistant that only returns valid JSON as specified."
        },
        {
          role: "user",
          content: prompt
        }
      ],
      response_format: { type: "json_object" }
    });

    // The response JSON will be in response.choices[0].message.content
    const raw = response.choices[0].message.content.trim();

    const clean = raw
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim();

    return JSON.parse(clean);
  } catch (err) {
    if (retries <= 0) {
      throw new Error("❌ GPT failed to return valid JSON");
    }
    console.log("⚠️ Retry GPT generation...");
    return generateCode(ticketKey, title, description, retries - 1);
  }
}

// ─── GitHub Functions ───────────────────────────────────────────────────────

async function getBaseSHA() {
  const { data } = await octokit.repos.getBranch({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    branch: process.env.GITHUB_BASE_BRANCH || "main",
  });
  return data.commit.sha;
}

async function createBranch(branchName, sha) {
  await octokit.git.createRef({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    ref: `refs/heads/${branchName}`,
    sha,
  });
}

async function commitFiles(branchName, files, commitMessage) {
  const { data: refData } = await octokit.git.getRef({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    ref: `heads/${branchName}`,
  });

  const latestCommitSHA = refData.object.sha;

  const { data: commitData } = await octokit.git.getCommit({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    commit_sha: latestCommitSHA,
  });

  const baseTreeSHA = commitData.tree.sha;

  const treeItems = await Promise.all(
    files.map(async (file) => {
      const { data: blob } = await octokit.git.createBlob({
        owner: process.env.GITHUB_OWNER,
        repo: process.env.GITHUB_REPO,
        content: Buffer.from(file.content).toString("base64"),
        encoding: "base64",
      });

      return {
        path: file.path,
        mode: "100644",
        type: "blob",
        sha: blob.sha,
      };
    })
  );

  const { data: newTree } = await octokit.git.createTree({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    base_tree: baseTreeSHA,
    tree: treeItems,
  });

  const { data: newCommit } = await octokit.git.createCommit({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    message: commitMessage,
    tree: newTree.sha,
    parents: [latestCommitSHA],
  });

  await octokit.git.updateRef({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    ref: `heads/${branchName}`,
    sha: newCommit.sha,
  });
}

async function createPR(branchName, ticketKey, title, summary) {
  const { data: pr } = await octokit.pulls.create({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    title: `[${ticketKey}] ${title}`,
    head: branchName,
    base: process.env.GITHUB_BASE_BRANCH || "main",
    body: `## Auto-generated from Jira

**Ticket:** ${ticketKey}
**Title:** ${title}

### What was implemented
${summary}

> ⚠️ This PR was auto-generated by GPT. Please review before merging.`,
    draft: true,
  });

  return pr.html_url;
}

// ─── Webhook Route ─────────────────────────────────────────────────────────

app.post("/webhook/jira", async (req, res) => {
  try {
    const event = req.body;

    if (event.webhookEvent !== "jira:issue_created") {
      return res.status(200).json({ message: "Ignored" });
    }

    const issue = event.issue;
    const ticketKey = issue.key;
    const title = issue.fields.summary;
    const description = issue.fields.description || "";

    console.log(`📋 ${ticketKey}: ${title}`);

    // 1. Generate Code
    const { files, summary } = await generateCode(
      ticketKey,
      title,
      description
    );

    console.log(`🤖 Generated ${files.length} files`);

    // 2. Create Branch
    const branchName = `feature/${ticketKey.toLowerCase()}-${slugify(title)}`;
    const baseSHA = await getBaseSHA();
    await createBranch(branchName, baseSHA);

    // 3. Commit Files
    const commitMessage = `feat(${ticketKey}): ${title}`;
    await commitFiles(branchName, files, commitMessage);

    // 4. Create PR
    const prUrl = await createPR(branchName, ticketKey, title, summary);

    console.log(`🚀 PR: ${prUrl}`);

    res.json({
      success: true,
      branch: branchName,
      pr: prUrl,
    });
  } catch (err) {
    console.error("❌ Error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Start Server ──────────────────────────────────────────────────────────

app.listen(3000, () => {
  console.log("🚀 Server running on http://localhost:3000");
  console.log("📡 POST /webhook/jira");
});