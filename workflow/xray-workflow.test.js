const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");

const {
  buildChromiumLaunchOptions,
  clickActualResultEditFallback,
  clickActualResultSaveButton,
  getXrayRowExecutionStatusFromText,
  isPointerInterceptionError,
  localSkipLabel,
  normalizeBrowserMode,
  normalizeWorkflowStatus,
  openTestExecution,
  openTestcaseExecution,
  ensureXrayTestExecutionsList,
  openXrayTestingBoard,
  prepareXrayTestExecutionsList,
  requireExecutionStatus,
  resolveXrayScope,
  shouldSkipExecutedRow,
} = require("./xray-workflow");
const {
  buildSetupLaunchCommand,
  checkExistingWorkflowService,
  createServer,
  startWorkflowServer,
  isWorkflowServiceHealth,
  validateWorkflowPayload,
} = require("./server");

test("normalizes workflow item statuses", () => {
  assert.equal(normalizeWorkflowStatus("pass"), "pass");
  assert.equal(normalizeWorkflowStatus("fail"), "fail");
  assert.equal(normalizeWorkflowStatus("PASS"), "pass");
  assert.equal(normalizeWorkflowStatus("anything else"), "pass");
  assert.equal(normalizeWorkflowStatus(undefined), "pass");
  assert.equal(normalizeWorkflowStatus("blocked"), "blocked");
  assert.equal(normalizeWorkflowStatus("BLOCKED"), "blocked");
  assert.equal(normalizeWorkflowStatus("na"), "na");
  assert.equal(normalizeWorkflowStatus("NA"), "na");
  assert.equal(normalizeWorkflowStatus("notrun"), "notrun");
  assert.equal(normalizeWorkflowStatus("NOTRUN"), "notrun");
});

test("requires Xray execution status click to report workflow success", async () => {
  await assert.rejects(
    () => requireExecutionStatus({}, "pass", async () => false, async () => true),
    /Could not set Xray status to pass/,
  );
  await assert.doesNotReject(() =>
    requireExecutionStatus({}, "fail", async () => true, async () => true),
  );
});

test("requires Xray execution status confirmation after click", async () => {
  await assert.rejects(
    () => requireExecutionStatus({}, "pass", async () => true, async () => false),
    /Xray status did not confirm as pass/,
  );
  await assert.doesNotReject(() =>
    requireExecutionStatus({}, "pass", async () => true, async () => true),
  );
});

test("validates optional workflow status in payload items", () => {
  const payload = validateWorkflowPayload({
    testExecutionSummary: "NS-15838 Test Execution",
    mode: "single",
    items: [
      {
        testcaseName: "TC 1",
        evidencePngDataUrl: "data:image/png;base64,AAAA",
        status: "PASS",
      },
      {
        testcaseName: "TC 2",
        evidencePngDataUrl: "data:image/png;base64,BBBB",
      },
    ],
  });

  assert.deepEqual(
    payload.items.map((item) => item.status),
    ["pass", "pass"],
  );
});

test("recognizes existing workflow service health response", () => {
  assert.equal(
    isWorkflowServiceHealth(
      { service: "Xray workflow service", status: "ready", port: 39291 },
      39291,
    ),
    true,
  );
  assert.equal(
    isWorkflowServiceHealth(
      { service: "Something else", status: "ready", port: 39291 },
      39291,
    ),
    false,
  );
});

test("checks whether occupied port belongs to workflow service", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          service: "Xray workflow service",
          status: "ready",
          port: server.address().port,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    assert.equal(
      await checkExistingWorkflowService(server.address().port, "127.0.0.1"),
      true,
    );
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

function getLocalPath(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path,
        timeout: 2000,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ statusCode: res.statusCode, body }));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`GET ${path} timed out`));
    });
    req.on("error", reject);
  });
}

function postLocalJson(port, path, payload = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        timeout: 2000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let responseBody = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          responseBody += chunk;
        });
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode,
            body: responseBody,
            json: responseBody ? JSON.parse(responseBody) : {},
          }),
        );
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`POST ${path} timed out`));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function listenOnRandomPort(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

test("serves the evidence UI from the local workflow server root", async () => {
  const server = await startWorkflowServer({ port: 0, host: "127.0.0.1" });

  try {
    const response = await getLocalPath(server.address().port, "/");

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /Xray Markdown Evidence Builder/);
    assert.match(response.body, /WORKFLOW_SERVICE_URL/);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("reports the actual local port when started dynamically", async () => {
  const server = await startWorkflowServer({ port: 0, host: "127.0.0.1" });

  try {
    const port = server.address().port;
    const response = await getLocalPath(port, "/health");
    const payload = JSON.parse(response.body);

    assert.equal(response.statusCode, 200);
    assert.equal(payload.status, "ready");
    assert.equal(payload.port, port);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("cancels a running workflow run through the local server", async () => {
  let abortSeen = false;
  const server = createServer({
    port: 0,
    host: "127.0.0.1",
    workflowRunner: (_payload, _notify, options) =>
      new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          abortSeen = true;
          reject(Object.assign(new Error("Workflow cancelled."), { code: "XRAY_WORKFLOW_CANCELLED" }));
        });
      }),
  });
  const port = await listenOnRandomPort(server);

  try {
    const start = await postLocalJson(port, "/workflow/start", {
      testExecutionSummary: "NS-1 Test Execution",
      browserMode: "headless",
      items: [
        {
          testcaseName: "Upload evidence",
          evidencePngDataUrl: "data:image/png;base64,AAAA",
          status: "pass",
        },
      ],
    });
    assert.equal(start.statusCode, 202);

    const cancel = await postLocalJson(
      port,
      `/workflow/${encodeURIComponent(start.json.runId)}/cancel`,
    );

    assert.equal(cancel.statusCode, 200);
    assert.equal(cancel.json.status, "cancelled");
    assert.equal(abortSeen, true);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("cancel workflow returns 404 for an unknown run", async () => {
  const server = createServer({ port: 0, host: "127.0.0.1" });
  const port = await listenOnRandomPort(server);

  try {
    const response = await postLocalJson(port, "/workflow/missing-run/cancel");

    assert.equal(response.statusCode, 404);
    assert.match(response.json.error, /not found/i);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("a run that never settles is failed by the watchdog and does not block the next run", async () => {
  let abortSeen = false;
  let secondInvoked = false;
  const server = createServer({
    port: 0,
    host: "127.0.0.1",
    watchdogMs: 100,
    workflowRunner: (payload, _notify, options) => {
      if (payload.testExecutionSummary === "run-1") {
        options.signal.addEventListener("abort", () => {
          abortSeen = true;
        });
        return new Promise(() => {});
      }
      secondInvoked = true;
      return Promise.resolve({ status: "success", message: "done", results: [] });
    },
  });
  const port = await listenOnRandomPort(server);
  const item = {
    testcaseName: "Upload evidence",
    evidencePngDataUrl: "data:image/png;base64,AAAA",
    status: "pass",
  };

  try {
    const start1 = await postLocalJson(port, "/workflow/start", {
      testExecutionSummary: "run-1",
      browserMode: "headless",
      items: [item],
    });

    let run1Snapshot;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      run1Snapshot = JSON.parse(
        (await getLocalPath(port, `/workflow/${encodeURIComponent(start1.json.runId)}`)).body,
      );
      if (run1Snapshot.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(run1Snapshot.status, "failed");
    assert.match(run1Snapshot.message, /timed out/i);
    assert.equal(abortSeen, true);

    const start2 = await postLocalJson(port, "/workflow/start", {
      testExecutionSummary: "run-2",
      browserMode: "headless",
      items: [item],
    });
    let run2Snapshot;
    for (let attempt = 0; attempt < 40 && !secondInvoked; attempt += 1) {
      run2Snapshot = JSON.parse(
        (await getLocalPath(port, `/workflow/${encodeURIComponent(start2.json.runId)}`)).body,
      );
      if (run2Snapshot.status === "success") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(secondInvoked, true);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("serializes two runs through a single queue instead of running them concurrently", async () => {
  let running = 0;
  let maxRunning = 0;
  let resolveFirst;
  const firstStarted = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  let secondInvoked = false;

  const server = createServer({
    port: 0,
    host: "127.0.0.1",
    workflowRunner: (payload) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      if (payload.testExecutionSummary === "run-2") secondInvoked = true;
      return new Promise((resolve) => {
        if (payload.testExecutionSummary === "run-1") {
          resolveFirst(() => {
            running -= 1;
            resolve({ status: "success", message: "done", results: [] });
          });
        } else {
          running -= 1;
          resolve({ status: "success", message: "done", results: [] });
        }
      });
    },
  });
  const port = await listenOnRandomPort(server);
  const item = {
    testcaseName: "Upload evidence",
    evidencePngDataUrl: "data:image/png;base64,AAAA",
    status: "pass",
  };

  try {
    const start1 = await postLocalJson(port, "/workflow/start", {
      testExecutionSummary: "run-1",
      browserMode: "headless",
      items: [item],
    });
    const start2 = await postLocalJson(port, "/workflow/start", {
      testExecutionSummary: "run-2",
      browserMode: "headless",
      items: [item],
    });

    const finishFirst = await firstStarted;

    const run2Snapshot = JSON.parse(
      (await getLocalPath(port, `/workflow/${encodeURIComponent(start2.json.runId)}`)).body,
    );
    assert.equal(run2Snapshot.status, "queued");
    assert.equal(secondInvoked, false);

    finishFirst();

    for (let attempt = 0; attempt < 20 && !secondInvoked; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(secondInvoked, true);
    assert.equal(maxRunning, 1);

    const run1Final = JSON.parse(
      (await getLocalPath(port, `/workflow/${encodeURIComponent(start1.json.runId)}`)).body,
    );
    assert.equal(run1Final.status, "success");
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("cancelling a run that is still waiting in the queue never invokes it", async () => {
  let resolveFirst;
  const invoked = [];
  const server = createServer({
    port: 0,
    host: "127.0.0.1",
    workflowRunner: (payload) =>
      new Promise((resolve) => {
        invoked.push(payload.testExecutionSummary);
        if (payload.testExecutionSummary === "run-1") {
          resolveFirst = () => resolve({ status: "success", message: "done", results: [] });
        } else {
          resolve({ status: "success", message: "done", results: [] });
        }
      }),
  });
  const port = await listenOnRandomPort(server);
  const item = {
    testcaseName: "Upload evidence",
    evidencePngDataUrl: "data:image/png;base64,AAAA",
    status: "pass",
  };

  try {
    await postLocalJson(port, "/workflow/start", {
      testExecutionSummary: "run-1",
      browserMode: "headless",
      items: [item],
    });
    const start2 = await postLocalJson(port, "/workflow/start", {
      testExecutionSummary: "run-2",
      browserMode: "headless",
      items: [item],
    });

    for (let attempt = 0; attempt < 20 && !resolveFirst; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const cancel2 = await postLocalJson(
      port,
      `/workflow/${encodeURIComponent(start2.json.runId)}/cancel`,
    );
    assert.equal(cancel2.statusCode, 200);
    assert.equal(cancel2.json.status, "cancelled");
    assert.deepEqual(invoked, ["run-1"]);

    resolveFirst();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(invoked, ["run-1"]);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("setup terminal command runs setup, doctor, and app launch", () => {
  const launch = buildSetupLaunchCommand("C:\\repo\\Xray-Evidence");
  const commandText = [launch.command, ...launch.args].join(" ");

  assert.match(commandText, /npm run setup/);
  assert.match(commandText, /npm run doctor/);
  assert.match(commandText, /npm run evidence:workflow/);
});

test("normalizes workflow browser mode", () => {
  assert.equal(normalizeBrowserMode("headed"), "headed");
  assert.equal(normalizeBrowserMode("headless"), "headless");
  assert.equal(normalizeBrowserMode("HEADed"), "headed");
  assert.equal(normalizeBrowserMode("invalid"), "headless");
  assert.equal(normalizeBrowserMode(undefined), "headless");
});

test("validates optional browser mode in workflow payload", () => {
  const payload = validateWorkflowPayload({
    testExecutionSummary: "NS-15838 Test Execution",
    browserMode: "headed",
    items: [
      {
        testcaseName: "TC 1",
        evidencePngDataUrl: "data:image/png;base64,AAAA",
      },
    ],
  });

  assert.equal(payload.browserMode, "headed");
});

test("defaults invalid workflow browser mode to headless", () => {
  const payload = validateWorkflowPayload({
    testExecutionSummary: "NS-15838 Test Execution",
    browserMode: "visible",
    items: [
      {
        testcaseName: "TC 1",
        evidencePngDataUrl: "data:image/png;base64,AAAA",
      },
    ],
  });

  assert.equal(payload.browserMode, "headless");
});

test("builds Playwright launch options from browser mode", () => {
  assert.equal(buildChromiumLaunchOptions("headless").headless, true);
  assert.equal(buildChromiumLaunchOptions("headed").headless, false);
  assert.equal(buildChromiumLaunchOptions("invalid").headless, true);
});

test("detects Xray execution row statuses from visible row text", () => {
  assert.equal(getXrayRowExecutionStatusFromText("62\nNS-21493\nName\nMANUAL\nNEW\nPASSED"), "passed");
  assert.equal(getXrayRowExecutionStatusFromText("62 NS-21493 Name MANUAL NEW FAILED"), "failed");
  assert.equal(getXrayRowExecutionStatusFromText("59 NS-21496 Name MANUAL NEW TO DO"), "todo");
  assert.equal(getXrayRowExecutionStatusFromText("59 NS-21496 Name MANUAL NEW"), "unknown");
});

test("skips only already executed rows", () => {
  assert.equal(shouldSkipExecutedRow("passed"), true);
  assert.equal(shouldSkipExecutedRow("failed"), true);
  assert.equal(shouldSkipExecutedRow("todo"), false);
  assert.equal(shouldSkipExecutedRow("unknown"), false);
});

test("detects Playwright pointer interception errors", () => {
  assert.equal(
    isPointerInterceptionError(
      new Error(
        '<div class="richMedia-resize-handle-left"></div> intercepts pointer events',
      ),
    ),
    true,
  );
  assert.equal(isPointerInterceptionError(new Error("button is disabled")), false);
});

test("testcase search retries with slash-safe title terms", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const previousDryRun = process.env.XRAY_DRY_RUN_AFTER_TESTCASE_ROW;
  process.env.XRAY_DRY_RUN_AFTER_TESTCASE_ROW = "1";

  try {
    await page.setContent(`
      <input placeholder="Search" />
      <div id="rows"></div>
      <script>
        const rows = document.getElementById("rows");
        const input = document.querySelector("input");
        const fullTitle = "Month grouping supports expand/collapse";
        function render() {
          rows.innerHTML = "";
          const query = input.value;
          if (query === "Month grouping supports expand collapse") {
            const row = document.createElement("div");
            row.setAttribute("role", "row");
            row.textContent = "16 NS-21539 " + fullTitle + " MANUAL NEW TO DO";
            rows.appendChild(row);
          }
        }
        input.addEventListener("input", render);
        input.addEventListener("keydown", render);
      </script>
    `);

    await assert.rejects(
      () => openTestcaseExecution(page, "Month grouping supports expand/collapse"),
      /Dry run stopped after matching and selecting testcase row/,
    );
  } finally {
    if (previousDryRun === undefined) {
      delete process.env.XRAY_DRY_RUN_AFTER_TESTCASE_ROW;
    } else {
      process.env.XRAY_DRY_RUN_AFTER_TESTCASE_ROW = previousDryRun;
    }
    await browser.close();
  }
});

test("opens the selected execution through its row action and confirms the execution board", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <input placeholder="Search" />
      <div role="row">
        <span>NS-14369 Test Execution</span>
        <button type="button" aria-label="Open test execution">Open</button>
      </div>
      <script>
        document.querySelector("button").addEventListener("click", () => {
          window.location.hash = "!page=test-execution-board&testExecutionId=14369";
        });
      </script>
    `);

    await openTestExecution(page, "NS-14369 Test Execution", {
      transitionTimeoutMs: 1000,
    });

    assert.match(page.url(), /page=test-execution-board/);
  } finally {
    await browser.close();
  }
});

test("opens an execution through its Xray execution issue link", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <input placeholder="Search" />
      <div role="row">
        <a href="/projects/NS?ac.testExecutionId=62850">NS-23493</a>
        <span>NS-14369 Test Execution</span>
      </div>
      <script>
        document.querySelector("a").addEventListener("click", (event) => {
          event.preventDefault();
          window.location.hash = "!page=test-execution-board&testExecutionId=62850";
        });
      </script>
    `);

    await openTestExecution(page, "NS-14369 Test Execution", {
      transitionTimeoutMs: 300,
    });

    assert.match(page.url(), /testExecutionId=62850/);
  } finally {
    await browser.close();
  }
});

test("does not continue when selecting an execution never opens its testcase board", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <input placeholder="Search" />
      <div role="row">
        <span>NS-14369 Test Execution</span>
      </div>
    `);

    await assert.rejects(
      () =>
        openTestExecution(page, "NS-14369 Test Execution", {
          transitionTimeoutMs: 300,
        }),
      /did not open its testcase board/i,
    );
  } finally {
    await browser.close();
  }
});

test("finds Actual Result Edit when the label container has no controls", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <main>
        <div><span>Actual Result</span></div>
        <div>
          <button type="button" id="edit">Edit</button>
        </div>
        <script>
          window.editClicks = 0;
          document.getElementById("edit").addEventListener("click", () => {
            window.editClicks += 1;
          });
        </script>
      </main>
    `);

    assert.equal(await clickActualResultEditFallback(page, "TC label-only section"), true);
    assert.equal(await page.evaluate(() => window.editClicks), 1);
  } finally {
    await browser.close();
  }
});

test("opens Actual Result editor from click-to-edit preview", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <main>
        <section>
          <h3>Actual Result</h3>
          <div id="preview" title="Click to edit">Preview unavailable</div>
        </section>
        <script>
          document.getElementById("preview").addEventListener("click", () => {
            const editor = document.createElement("div");
            editor.setAttribute("contenteditable", "true");
            editor.textContent = "";
            document.querySelector("section").appendChild(editor);
          });
        </script>
      </main>
    `);

    assert.equal(await clickActualResultEditFallback(page, "TC preview editor"), true);
    await page.locator('[contenteditable="true"]').waitFor();
  } finally {
    await browser.close();
  }
});

test("falls back to DOM click when rich media overlay intercepts Save", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <button id="save" type="button" style="position:absolute;left:80px;top:80px;width:100px;height:40px">Save</button>
      <div class="richMedia-resize-handle-left" style="position:absolute;left:70px;top:70px;width:140px;height:70px;background:rgba(255,0,0,0.01)"></div>
      <script>
        window.saved = 0;
        document.getElementById("save").addEventListener("click", () => {
          window.saved += 1;
        });
      </script>
    `);

    await clickActualResultSaveButton(page.locator("#save"), "TC overlay test");
    assert.equal(await page.evaluate(() => window.saved), 1);
  } finally {
    await browser.close();
  }
});

test("localSkipLabel skips Fail only when passOnly is on", () => {
  assert.equal(localSkipLabel("pass", true), "");
  assert.equal(localSkipLabel("fail", false), "");
  assert.equal(localSkipLabel("fail", true), "Fail (Pass-only upload is on)");
  assert.equal(localSkipLabel("blocked", false), "Blocked");
  assert.equal(localSkipLabel("na", true), "N/A");
  assert.equal(localSkipLabel("notrun", false), "Not Run");
});

test("validateWorkflowPayload only enables passOnly for boolean true", () => {
  const base = {
    testExecutionSummary: "NS-15838 Test Execution",
    items: [
      {
        testcaseName: "Login flow",
        status: "fail",
        evidencePngDataUrl: "data:image/png;base64,AAAA",
      },
    ],
  };
  assert.equal(validateWorkflowPayload({ ...base }).passOnly, false);
  assert.equal(validateWorkflowPayload({ ...base, passOnly: "true" }).passOnly, false);
  assert.equal(validateWorkflowPayload({ ...base, passOnly: 1 }).passOnly, false);
  assert.equal(validateWorkflowPayload({ ...base, passOnly: true }).passOnly, true);
});

// Fake Jira served from memory (no network): a sidebar with Apps > Xray > Testing Board.
function fakeJiraSidebarHtml({ appsExpanded = false, withTestingBoard = true } = {}) {
  return `
    <nav>
      <button id="apps" aria-expanded="${appsExpanded}">Apps</button>
      <button aria-label="More actions for Apps">...</button>
      <div id="appsMenu" ${appsExpanded ? "" : "hidden"}>
        <button id="xray" aria-expanded="false">Xray</button>
        <div id="xrayMenu" hidden>
          ${
            withTestingBoard
              ? '<a href="/jira/software/projects/NS/apps/app-uuid/env-uuid/testing-board">Testing Board</a>'
              : '<a href="/jira/apps/other">Getting Started</a>'
          }
        </div>
      </div>
    </nav>
    <script>
      const toggle = (button, menu) => button.addEventListener("click", () => {
        const open = button.getAttribute("aria-expanded") === "true";
        button.setAttribute("aria-expanded", String(!open));
        menu.hidden = open;
      });
      toggle(document.getElementById("apps"), document.getElementById("appsMenu"));
      toggle(document.getElementById("xray"), document.getElementById("xrayMenu"));
    </script>`;
}

async function openFakeJira(page, sidebarOptions) {
  await page.route("https://jira.test/**", (route) => {
    const { pathname } = new URL(route.request().url());
    return route.fulfill({
      contentType: "text/html",
      body: /\/testing-board$/.test(pathname)
        ? "<h1>Xray board</h1>"
        : fakeJiraSidebarHtml(sidebarOptions),
    });
  });
  await page.goto("https://jira.test/jira/software/projects/NS/summary");
}

test("opens the Xray Testing Board through the Jira sidebar without a hardcoded URL", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await openFakeJira(page);
    const boardUrl = await openXrayTestingBoard(page, { timeoutMs: 3000 });

    assert.match(page.url(), /\/apps\/app-uuid\/env-uuid\/testing-board$/);
    assert.equal(boardUrl, page.url());
  } finally {
    await browser.close();
  }
});

test("sidebar navigation does not collapse sections that are already expanded", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await openFakeJira(page, { appsExpanded: true });
    await openXrayTestingBoard(page, { timeoutMs: 3000 });

    assert.match(page.url(), /\/testing-board$/);
  } finally {
    await browser.close();
  }
});

test("sidebar navigation reports a clear error when Testing Board is missing under Xray", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await openFakeJira(page, { withTestingBoard: false });

    await assert.rejects(
      () => openXrayTestingBoard(page, { timeoutMs: 600 }),
      /"Testing Board" was not found under Apps > Xray/,
    );
  } finally {
    await browser.close();
  }
});

// Fake Xray app page: the URL hash tells which Xray route is showing; the "Test
// Executions" breadcrumb switches the route back to the list.
async function openFakeXrayRoute(page, hash, { withBreadcrumb = true } = {}) {
  await page.route("https://jira.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `
        <input placeholder="Search" />
        ${withBreadcrumb ? '<a href="#" id="crumb">Test Executions</a>' : ""}
        <script>
          window.crumbClicks = 0;
          const crumb = document.getElementById("crumb");
          if (crumb) crumb.addEventListener("click", (event) => {
            event.preventDefault();
            window.crumbClicks += 1;
            window.location.hash = "page=test-executions";
          });
        </script>`,
    }),
  );
  await page.goto(`https://jira.test/jira/apps/a/b/testing-board${hash}`);
}

test("returns to the test executions list when Xray restores the last execution board", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await openFakeXrayRoute(page, "#page=test-execution-board&testExecutionId=73367");

    await ensureXrayTestExecutionsList(page, { timeoutMs: 3000 });

    assert.match(page.url(), /#page=test-executions$/);
    assert.equal(await page.evaluate(() => window.crumbClicks), 1);
  } finally {
    await browser.close();
  }
});

test("returns to the test executions list when Xray restores a testcase details page", async () => {
  // A finished run leaves Xray on #page=test-run (the testcase details page); the next
  // run's sidebar visit restores it, and only the list route has the search table.
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await openFakeXrayRoute(page, "#page=test-run&testExecutionKey=NS-1&testKey=NS-2");

    await ensureXrayTestExecutionsList(page, { timeoutMs: 3000 });

    assert.match(page.url(), /#page=test-executions$/);
    assert.equal(await page.evaluate(() => window.crumbClicks), 1);
  } finally {
    await browser.close();
  }
});

test("prepareXrayTestExecutionsList leaves a restored testcase details page before waiting for the list", async () => {
  // The details page has no search box or rows, so waiting for "list loaded" first would
  // spin for 3 minutes and never reach the breadcrumb that leads back to the list.
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.route("https://jira.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <a href="#" id="crumb">Test Executions</a>
          <input id="search" placeholder="Search" hidden />
          <script>
            const sync = () => {
              document.getElementById("search").hidden = !location.hash.includes("page=test-executions");
            };
            window.addEventListener("hashchange", sync);
            sync();
            document.getElementById("crumb").addEventListener("click", (event) => {
              event.preventDefault();
              location.hash = "page=test-executions";
            });
          </script>`,
      }),
    );
    await page.goto(
      "https://jira.test/jira/apps/a/b/testing-board#page=test-run&testExecutionKey=NS-1&testKey=NS-2",
    );

    await prepareXrayTestExecutionsList(page, () => {}, { timeoutMs: 8000 });

    assert.match(page.url(), /#page=test-executions$/);
  } finally {
    await browser.close();
  }
});

test("prepareXrayTestExecutionsList leaves a restored board whose route hash is written late", async () => {
  // Live Xray writes the restored route (#page=...) well after the Testing Board URL loads.
  // The board has its own search box, so "list loaded" is true there, and the old code
  // saw no page= hash, assumed the list, and searched the wrong page (rowCount: 0).
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.route("https://jira.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <input id="search" placeholder="Search" />
          <a href="#" id="crumb">Test Executions</a>
          <script>
            document.getElementById("crumb").addEventListener("click", (event) => {
              event.preventDefault();
              location.hash = "page=test-executions";
            });
            setTimeout(() => {
              if (!location.hash) location.hash = "page=test-execution-board&testExecutionId=74088";
            }, 10000);
          </script>`,
      }),
    );
    await page.goto("https://jira.test/jira/apps/a/b/testing-board");

    await prepareXrayTestExecutionsList(page, () => {}, { timeoutMs: 8000 });

    assert.match(page.url(), /#page=test-executions$/);
  } finally {
    await browser.close();
  }
});

test("leaves the test executions list alone when it is already showing", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await openFakeXrayRoute(page, "#page=test-executions");

    await ensureXrayTestExecutionsList(page, { timeoutMs: 3000 });

    assert.equal(await page.evaluate(() => window.crumbClicks), 0);
  } finally {
    await browser.close();
  }
});

test("reports a clear error when the Test Executions breadcrumb is missing", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await openFakeXrayRoute(page, "#page=test-execution-board&testExecutionId=1", {
      withBreadcrumb: false,
    });

    await assert.rejects(
      () => ensureXrayTestExecutionsList(page, { timeoutMs: 800, breadcrumbTimeoutMs: 800 }),
      /Test Executions breadcrumb/,
    );
  } finally {
    await browser.close();
  }
});

test("waits for a slow-rendering Test Executions breadcrumb instead of giving up after 5s", async () => {
  // Live Xray (Forge) keeps its frame empty for ~8s and only shows the breadcrumb ~16s
  // after the board opens, so a fixed 5s visibility check reported "not found".
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.route("https://jira.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <input placeholder="Search" />
          <script>
            window.crumbClicks = 0;
            setTimeout(() => {
              const crumb = document.createElement("a");
              crumb.href = "#";
              crumb.textContent = "Test Executions";
              crumb.addEventListener("click", (event) => {
                event.preventDefault();
                window.crumbClicks += 1;
                window.location.hash = "page=test-executions";
              });
              document.body.appendChild(crumb);
            }, 10000);
          </script>`,
      }),
    );
    await page.goto(
      "https://jira.test/jira/apps/a/b/testing-board#page=test-execution-board&testExecutionId=7",
    );

    await ensureXrayTestExecutionsList(page, { timeoutMs: 5000, breadcrumbTimeoutMs: 25000 });

    assert.match(page.url(), /#page=test-executions$/);
    assert.equal(await page.evaluate(() => window.crumbClicks), 1);
  } finally {
    await browser.close();
  }
});

test("resolveXrayScope picks the Forge iframe that has content over an empty helper frame", async () => {
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.route("https://jira.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <iframe src="https://helper.atlassian-dev.net/blank"></iframe>
          <iframe src="https://app.atlassian-dev.net/xray"></iframe>`,
      }),
    );
    await page.route("https://helper.atlassian-dev.net/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<body></body>" }),
    );
    await page.route("https://app.atlassian-dev.net/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<body>Test Executions</body>" }),
    );
    await page.goto("https://jira.test/jira/software/projects/NS/summary");
    await page.waitForLoadState("load");

    const scope = await resolveXrayScope(page);

    assert.equal(scope.url(), "https://app.atlassian-dev.net/xray");
  } finally {
    await browser.close();
  }
});

test("resolveXrayScope waits for the Xray frame to render instead of locking onto an empty helper frame", async () => {
  // Live Xray: right after the route changes both Forge frames are empty for a few
  // seconds. Falling back to the first (permanently empty) one made every later
  // waitForSelector("body") hang for 30s, so the testcase details page "was not found".
  const { chromium } = require("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.route("https://jira.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <iframe src="https://helper.atlassian-dev.net/blank"></iframe>
          <iframe src="https://app.atlassian-dev.net/xray"></iframe>`,
      }),
    );
    await page.route("https://helper.atlassian-dev.net/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<body></body>" }),
    );
    await page.route("https://app.atlassian-dev.net/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<body><script>
          setTimeout(() => { document.body.textContent = "Test Executions"; }, 3000);
        </script></body>`,
      }),
    );
    await page.goto("https://jira.test/jira/software/projects/NS/summary");
    await page.waitForLoadState("load");

    const scope = await resolveXrayScope(page, { contentTimeoutMs: 15000 });

    assert.equal(scope.url(), "https://app.atlassian-dev.net/xray");
  } finally {
    await browser.close();
  }
});
