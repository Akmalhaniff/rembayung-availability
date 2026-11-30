// Keeps availability.json / opened.json in the GitHub repo, so the data survives
// Cloud Run restarts (its disk is wiped on every cold start / redeploy) and the
// GitHub Pages copy of the site stays current.
//
// Enabled when GITHUB_TOKEN is set (a fine-grained token with "Contents: Read and
// write" on this repo only). Optional: GITHUB_REPO (owner/name), GITHUB_BRANCH.

import fs from 'fs/promises';
import path from 'path';

const TOKEN = process.env.GITHUB_TOKEN || '';
const REPO = process.env.GITHUB_REPO || 'Akmalhaniff/rembayung-availability';
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const FILES = ['availability.json', 'opened.json'];

export const githubStoreEnabled = Boolean(TOKEN);

async function gh(method, url, body) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'rembayung-availability'
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) {
    const err = new Error(`GitHub ${method} ${url} -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

// Download the latest data files from the repo into `dir` (on server start).
export async function restoreFromGitHub(dir) {
  if (!githubStoreEnabled) return false;
  let restored = 0;
  for (const name of FILES) {
    try {
      const file = await gh('GET', `/contents/${name}?ref=${encodeURIComponent(BRANCH)}`);
      const text = Buffer.from(file.content, 'base64').toString('utf8');
      JSON.parse(text.replace(/^﻿/, '')); // only restore valid JSON
      await fs.writeFile(path.join(dir, name), text, 'utf8');
      restored++;
    } catch (err) {
      console.warn(`[GitHub] Could not restore ${name}: ${err.message}`);
    }
  }
  console.log(`[GitHub] Restored ${restored}/${FILES.length} data files from ${REPO}@${BRANCH}`);
  return restored > 0;
}

// Commit the current data files to the repo as ONE commit.
export async function saveToGitHub(dir, message) {
  if (!githubStoreEnabled) return false;
  const files = [];
  for (const name of FILES) {
    try { files.push({ name, content: await fs.readFile(path.join(dir, name), 'utf8') }); } catch { /* missing */ }
  }
  if (files.length === 0) return false;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const ref = await gh('GET', `/git/ref/heads/${BRANCH}`);
      const parentSha = ref.object.sha;
      const parent = await gh('GET', `/git/commits/${parentSha}`);
      const tree = await gh('POST', '/git/trees', {
        base_tree: parent.tree.sha,
        tree: files.map(f => ({ path: f.name, mode: '100644', type: 'blob', content: f.content }))
      });
      if (tree.sha === parent.tree.sha) return false; // nothing changed
      const commit = await gh('POST', '/git/commits', { message, tree: tree.sha, parents: [parentSha] });
      await gh('PATCH', `/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: false });
      console.log(`[GitHub] Saved data (${commit.sha.slice(0, 7)})`);
      return true;
    } catch (err) {
      // 422 = branch moved (someone else pushed) -> retry on the new tip
      if (err.status === 422 && attempt < 3) continue;
      console.warn(`[GitHub] Save failed: ${err.message}`);
      return false;
    }
  }
  return false;
}
