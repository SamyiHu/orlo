import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ApiError, parseApiResponse, resolveDshScopedUrl } from "../src/api/client.ts";

describe("parseApiResponse (single-consumption response parser)", () => {
  it("handles HTTP 500 plain text without throwing body stream already read", async () => {
    const res = new Response("Internal Server Error: upstream gateway crashed", {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "text/plain" },
    });
    await assert.rejects(
      () => parseApiResponse(res),
      (err: any) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 500);
        assert.doesNotMatch(err.message, /body stream already read/i);
        assert.match(err.message, /Internal Server Error: upstream gateway crashed/);
        return true;
      }
    );
  });

  it("handles HTTP 500 empty body without throwing body stream already read", async () => {
    const res = new Response("", { status: 500, statusText: "Internal Server Error" });
    await assert.rejects(
      () => parseApiResponse(res),
      (err: any) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 500);
        assert.doesNotMatch(err.message, /body stream already read/i);
        assert.match(err.message, /HTTP 500/);
        return true;
      }
    );
  });

  it("handles HTTP 502 invalid JSON without throwing body stream already read", async () => {
    const res = new Response("{broken json payload", {
      status: 502,
      statusText: "Bad Gateway",
      headers: { "Content-Type": "application/json" },
    });
    await assert.rejects(
      () => parseApiResponse(res),
      (err: any) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 502);
        assert.doesNotMatch(err.message, /body stream already read/i);
        assert.match(err.message, /broken json payload/);
        return true;
      }
    );
  });

  it("extracts structured error, code, stderr_tail and exit_code from JSON errors", async () => {
    const payload = {
      error: "Failed to start ACP session with 'dsh-acp': subprocess exited (rc=127)",
      code: "acp_process_exited",
      detail: "Failed to start ACP session with 'dsh-acp'",
      stderr_tail: "dsh-acp: ENOENT config missing",
      exit_code: 127,
    };
    const res = new Response(JSON.stringify(payload), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
    await assert.rejects(
      () => parseApiResponse(res),
      (err: any) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "acp_process_exited");
        assert.equal(err.exitCode, 127);
        assert.match(err.stderrTail, /ENOENT config missing/);
        assert.match(err.message, /dsh-acp/);
        assert.match(err.message, /ENOENT config missing/);
        return true;
      }
    );
  });

  it("parses HTTP 200 valid JSON and HTTP 204 empty body cleanly", async () => {
    const okRes = new Response(JSON.stringify({ ok: true, count: 3 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const data = await parseApiResponse<{ ok: boolean; count: number }>(okRes);
    assert.deepEqual(data, { ok: true, count: 3 });

    const emptyRes = new Response(null, { status: 204 });
    const emptyData = await parseApiResponse(emptyRes);
    assert.deepEqual(emptyData, {});
  });
});

describe("resolveDshScopedUrl (Tauri tauri.localhost -> 127.0.0.1 backend routing)", () => {
  it("routes plugin /<id>/* and /api/* requests to window.__WF_API_BASE__ in Tauri Desktop", () => {
    const prevWin = (globalThis as any).window;
    (globalThis as any).window = { __WF_API_BASE__: "http://127.0.0.1:54321/" };
    try {
      assert.equal(
        resolveDshScopedUrl("/computer-use/op", "http://tauri.localhost", "computer-use", "computer-use"),
        "http://127.0.0.1:54321/api/plugins/computer-use/dsh/op"
      );
      assert.equal(
        resolveDshScopedUrl(
          "/computer-use/config",
          "http://tauri.localhost",
          "computer-use",
          "computer-use",
          "C:/Work/Demo"
        ),
        "http://127.0.0.1:54321/api/plugins/computer-use/dsh/config?workspace=C%3A%2FWork%2FDemo"
      );
      assert.equal(
        resolveDshScopedUrl(
          "/computer-use/captures/dcap_1.png",
          "http://tauri.localhost",
          "computer-use",
          "computer-use"
        ),
        "http://127.0.0.1:54321/api/plugins/computer-use/dsh/captures/dcap_1.png"
      );
      assert.equal(
        resolveDshScopedUrl("/api/desktop/status", "http://tauri.localhost", "computer-use", "computer-use"),
        "http://127.0.0.1:54321/api/desktop/status"
      );
      assert.equal(
        resolveDshScopedUrl("https://example.com/foo", "http://tauri.localhost", "computer-use", "computer-use"),
        null
      );
    } finally {
      if (prevWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWin;
    }
  });
});
