import assert from "node:assert/strict";
import { parseWebAddressCandidate, splitInlineTextLinks } from "../src/utils/webLinks.ts";

// 1. Long OAuth URL (exact shape from user screenshot)
{
  const oauth =
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A55467%2Foauth2callback&response_type=code&scope=openid+email+profile";
  const parsed = parseWebAddressCandidate(oauth);
  assert.ok(parsed);
  assert.equal(parsed.url, oauth);
  assert.equal(parsed.kind, "url");

  const segs = splitInlineTextLinks(`点击打开：${oauth}。`);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0], { type: "text", text: "点击打开：" });
  assert.equal(segs[1].type, "link");
  if (segs[1].type === "link") {
    assert.equal(segs[1].target.url, oauth);
  }
  assert.deepEqual(segs[2], { type: "text", text: "。" });
}

// 2. Local & LAN host:port addresses (inline code + prose)
{
  const addr = parseWebAddressCandidate("127.0.0.1:55467");
  assert.deepEqual(addr, {
    display: "127.0.0.1:55467",
    url: "http://127.0.0.1:55467",
    kind: "address",
  });

  const lh = parseWebAddressCandidate("localhost:8766/api/health");
  assert.deepEqual(lh, {
    display: "localhost:8766/api/health",
    url: "http://localhost:8766/api/health",
    kind: "address",
  });

  const wildcard = parseWebAddressCandidate("0.0.0.0:5173");
  assert.deepEqual(wildcard, {
    display: "0.0.0.0:5173",
    url: "http://127.0.0.1:5173",
    kind: "address",
  });

  const ipv6 = parseWebAddressCandidate("[::1]:3000/test");
  assert.deepEqual(ipv6, {
    display: "[::1]:3000/test",
    url: "http://[::1]:3000/test",
    kind: "address",
  });

  const www = parseWebAddressCandidate("www.github.com/openai");
  assert.deepEqual(www, {
    display: "www.github.com/openai",
    url: "https://www.github.com/openai",
    kind: "url",
  });
}

// 3. Zero false positives on file:line references, versions, timestamps, dangerous schemes
{
  assert.equal(parseWebAddressCandidate("AgentMarkdown.tsx:247"), null);
  assert.equal(parseWebAddressCandidate("lib.rs:884"), null);
  assert.equal(parseWebAddressCandidate("v2.0.17"), null);
  assert.equal(parseWebAddressCandidate("11:40:18"), null);
  assert.equal(parseWebAddressCandidate("999.0.0.1:8080"), null);
  assert.equal(parseWebAddressCandidate("127.0.0.1:99999"), null);
  assert.equal(parseWebAddressCandidate("javascript:alert(1)"), null);
  assert.equal(parseWebAddressCandidate("data:text/html,hi"), null);
  assert.equal(parseWebAddressCandidate("file:///C:/foo/bar.txt"), null);
}

// 4. Balanced parens preserved while outer prose parens are stripped
{
  const segs = splitInlineTextLinks("详见 (https://en.wikipedia.org/wiki/Rust_(programming_language)) 和 127.0.0.1:55467！");
  assert.equal(segs.filter((s) => s.type === "link").length, 2);
  const links = segs.filter((s) => s.type === "link");
  if (links[0].type === "link") {
    assert.equal(links[0].target.url, "https://en.wikipedia.org/wiki/Rust_(programming_language)");
  }
  if (links[1].type === "link") {
    assert.equal(links[1].target.url, "http://127.0.0.1:55467");
  }
}

console.log("PASS webLinks.test.ts (all assertions ok)");
