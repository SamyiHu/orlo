import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ApiError, parseApiResponse } from "../src/api/client.ts";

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
