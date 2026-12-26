import { assert, describe, it } from "@effect/vitest";

import {
  mayContainT3PromptInstructions,
  prependMemoryHints,
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("spend at most 270 bytes on memory, and none while it is off", () => {
    const bytes = (memoryRouting: boolean) =>
      Buffer.byteLength(t3CodeOrchestrationInstructions({ memoryRouting }));
    assert.equal(
      t3CodeOrchestrationInstructions({ memoryRouting: false }),
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
    );
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "t3_memory");
    assert.include(t3CodeOrchestrationInstructions({ memoryRouting: true }), "`t3_memory`");
    assert.isAtMost(bytes(true) - bytes(false), 270);
  });

  it("send the memory index until it is delivered, and nothing while memory is off", () => {
    const memoryManifest = "<t3_memory_index>ports</t3_memory_index>";
    const prompt = (input: Partial<Parameters<typeof t3OrchestrationPrompt>[0]>) =>
      t3OrchestrationPrompt({
        prompt: "Hi.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        memoryManifest,
        ...input,
      });
    assert.equal(prompt({}), "Hi.");
    assert.include(prompt({ memoryRouting: true }), "`t3_memory`");
    assert.include(prompt({ memoryRouting: true }), memoryManifest);
    assert.equal(prompt({ memoryRouting: true, memoryDelivered: true }), "Hi.");
    const withoutTools = prompt({ memoryRouting: true, hasT3Mcp: false });
    assert.include(withoutTools, memoryManifest);
    assert.notInclude(withoutTools, "`t3_memory`");

    const system = (memoryRouting: boolean, hasT3Mcp = true) =>
      t3OrchestrationSystemPrompt(hasT3Mcp, false, false, { memoryRouting, memoryManifest });
    assert.equal(system(false), t3OrchestrationSystemPrompt(true, false, false));
    assert.isUndefined(system(false, false));
    assert.isTrue(system(true)?.endsWith(memoryManifest));
    assert.equal(system(true, false), memoryManifest);

    const off = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const on = { ...off, hasMemoryTools: true, memoryManifest };
    const acp = (state: typeof off | typeof on, previousState?: typeof off | typeof on) =>
      t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state,
        ...(previousState === undefined ? {} : { previousState }),
      });
    assert.equal(acp({ ...off, memoryManifest }), acp(off));
    assert.include(acp(on, off), memoryManifest);
    assert.equal(acp(on, { ...on }), "Hi.");
    assert.include(acp({ ...on, memoryManifest: "NEW INDEX" }, on), "NEW INDEX");
  });

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const hinted = prependMemoryHints(
      "Install it.\n\nThen test.",
      "<t3_memory_hint>\n- pnpm\n</t3_memory_hint>\n<t3_memory_hint>\n- vitest\n</t3_memory_hint>",
    );
    const wrappedHinted = t3AcpPromptWithInstructions({
      prompt: hinted,
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    const hintedWrapped = prependMemoryHints(
      t3AcpPromptWithInstructions({
        prompt: "Install it.\n\nThen test.",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools: false,
        },
      }),
      "<t3_memory_hint>\n- pnpm\n</t3_memory_hint>",
    );
    for (const echoed of [
      hinted,
      `${hinted}\n${runtimeBlock}`,
      wrappedHinted,
      hintedWrapped,
      `${hintedWrapped}\n${runtimeBlock}`,
    ]) {
      assert.equal(stripT3PromptInstructions(echoed), "Install it.\n\nThen test.");
    }
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);

    assert.isTrue(mayContainT3PromptInstructions("<t3_memory_hint>\n- [mem_1] truncated"));
    assert.isFalse(mayContainT3PromptInstructions("Plain follow-up prompt."));
  });
});
