import { describe, expect, it } from "vitest";
import {
  isDuplicateRealtimeTurnMessage,
  isExpectedRealtimeInterruption,
  RealtimeTurnCoordinator,
} from "./realtime-turn-coordinator";

describe("RealtimeTurnCoordinator", () => {
  it("waits for completed input transcription before releasing a tool call", () => {
    const coordinator = new RealtimeTurnCoordinator();
    const turn = coordinator.beginTurn("turn-one");
    coordinator.associateInputItem("input-one", turn.id);
    coordinator.responseCreated("response-one");
    coordinator.queueToolCall({
      responseId: "response-one",
      callId: "call-one",
      name: "submit_workrate_turn",
      arguments: JSON.stringify({ text: "Find the latest enquiry" }),
    });

    expect(coordinator.finishResponse("response-one", "completed")).toBeNull();
    expect(coordinator.isWaitingForTranscript("response-one")).toBe(true);
    expect(coordinator.takeCompletedResponseForTurn(turn.id)).toBeNull();

    coordinator.completeInputTranscript("input-one", "Find the latest enquiry");
    expect(coordinator.takeCompletedResponseForTurn(turn.id)).toMatchObject({
      turn: { inputTranscriptComplete: true, text: "Find the latest enquiry" },
      toolCall: { callId: "call-one" },
    });
    expect(coordinator.isWaitingForTranscript("response-one")).toBe(false);
  });

  it("expires missing transcripts so pending tool calls can be discarded safely", () => {
    const coordinator = new RealtimeTurnCoordinator();
    const turn = coordinator.beginTurn("turn-one");
    coordinator.responseCreated("response-one");
    coordinator.queueToolCall({
      responseId: "response-one",
      callId: "call-one",
      name: "submit_workrate_turn",
      arguments: JSON.stringify({ text: "Add £50 for materials" }),
    });

    coordinator.finishResponse("response-one", "completed");
    const expired = coordinator.expireWaitingResponse("response-one");
    expect(expired?.toolCall?.callId).toBe("call-one");
    expect(coordinator.isWaitingForTranscript("response-one")).toBe(false);
    expect(turn.inputTranscriptComplete).toBe(false);
  });

  it("allows ordinary direct conversation without waiting for a transcription or tool call", () => {
    const coordinator = new RealtimeTurnCoordinator();
    const turn = coordinator.beginTurn("turn-one");
    coordinator.responseCreated("response-one");

    expect(coordinator.finishResponse("response-one", "completed")).toMatchObject({
      turn: { id: turn.id, inputTranscriptComplete: false },
    });
    expect(coordinator.isWaitingForTranscript("response-one")).toBe(false);
  });

  it("keeps an issued tool call from a canceled response and keeps the user's next turn current", () => {
    const coordinator = new RealtimeTurnCoordinator();
    const first = coordinator.beginTurn("turn-one", "Read the appointment");
    coordinator.associateInputItem("input-one", first.id);
    coordinator.responseCreated("response-one");
    coordinator.queueToolCall({
      responseId: "response-one",
      callId: "call-one",
      name: "submit_workrate_turn",
      arguments: JSON.stringify({ text: first.text }),
    });
    const second = coordinator.beginTurn("turn-two", "Stop, I meant the other appointment");

    expect(coordinator.finishResponse("response-one", "cancelled")?.toolCall?.callId).toBe("call-one");
    coordinator.responseCreated("response-two");
    expect(coordinator.finishResponse("response-two", "cancelled")).toBeNull();
    expect(coordinator.isSuperseded(first.id)).toBe(true);
    expect(coordinator.completeInputTranscript("late-input", "Read the old appointment")).toBeNull();
    expect(second.text).toBe("Stop, I meant the other appointment");
    expect(coordinator.isCurrentTurn("turn-two")).toBe(true);
    expect(coordinator.hasActiveResponse()).toBe(false);
  });

  it("keeps request and reply claims idempotent per turn", () => {
    const coordinator = new RealtimeTurnCoordinator();
    coordinator.beginTurn("turn-one", "Yes");
    expect(coordinator.claimTurn("turn-one")).toBe(true);
    expect(coordinator.claimTurn("turn-one")).toBe(false);
    expect(coordinator.claimReply("turn-one")).toBe(true);
    expect(coordinator.claimReply("turn-one")).toBe(false);
  });

  it("recognizes duplicate-in-progress and expected interruption errors", () => {
    expect(isDuplicateRealtimeTurnMessage("This request is already being processed.")).toBe(true);
    expect(isDuplicateRealtimeTurnMessage("I'm already working on that request. You don't need to submit it again.")).toBe(true);
    expect(isDuplicateRealtimeTurnMessage("The action has already completed.")).toBe(false);
    expect(isExpectedRealtimeInterruption("response_cancel_not_active", "")).toBe(true);
    expect(isExpectedRealtimeInterruption("", "The response was interrupted.")).toBe(true);
    expect(isExpectedRealtimeInterruption("invalid_tool_arguments", "The request is invalid.")).toBe(false);
  });
});
