export type RealtimeToolCall = {
  responseId: string;
  callId: string;
  name: string;
  arguments: string;
};

export type RealtimeUserTurn = {
  id: string;
  text: string;
  inputTranscriptComplete: boolean;
  assistantText: string;
  discarded: boolean;
};

export type CompletedRealtimeResponse = {
  responseId: string;
  turn: RealtimeUserTurn;
  toolCall?: RealtimeToolCall;
};

export function isDuplicateRealtimeTurnMessage(message: string) {
  return /already (?:being processed|working on that request)|duplicate voice turn/i.test(message);
}

export function isExpectedRealtimeInterruption(code: string, message: string) {
  return /^(?:response_cancel_not_active|conversation_already_has_active_response|response_cancelled|response_interrupted|output_audio_buffer_clear_not_active)$/i.test(code) ||
    /response (?:was )?(?:cancelled|canceled|interrupted)|already has an active response|no response to cancel|output audio buffer.*(?:clear|empty)/i.test(message);
}

export class RealtimeTurnCoordinator {
  private readonly turns = new Map<string, RealtimeUserTurn>();
  private readonly itemTurns = new Map<string, string>();
  private readonly responseTurns = new Map<string, string>();
  private readonly activeResponses = new Set<string>();
  private readonly toolCalls = new Map<string, RealtimeToolCall>();
  private readonly waitingResponses = new Map<string, CompletedRealtimeResponse>();
  private readonly claimedTurns = new Set<string>();
  private readonly repliedTurns = new Set<string>();
  private readonly answeredTurns = new Set<string>();
  private currentTurnId: string | null = null;
  private nextResponseTurnId: string | null = null;

  beginTurn(id: string, text = ""): RealtimeUserTurn {
    const turn: RealtimeUserTurn = {
      id,
      text,
      inputTranscriptComplete: Boolean(text.trim()),
      assistantText: "",
      discarded: false,
    };
    this.turns.set(id, turn);
    this.currentTurnId = id;
    this.nextResponseTurnId = id;
    this.trim();
    return turn;
  }

  associateInputItem(itemId: string, turnId = this.currentTurnId) {
    if (turnId && this.turns.has(turnId) && !this.itemTurns.has(itemId)) this.itemTurns.set(itemId, turnId);
  }

  completeInputTranscript(itemId: string | undefined, text: string) {
    const turnId = itemId ? this.itemTurns.get(itemId) : this.currentTurnId;
    const turn = turnId ? this.turns.get(turnId) : undefined;
    if (!turn) return null;
    turn.text = text.trim();
    turn.inputTranscriptComplete = true;
    return turn;
  }

  queueResponseForTurn(turnId: string) {
    if (this.turns.has(turnId)) this.nextResponseTurnId = turnId;
  }

  responseCreated(responseId: string) {
    if (!responseId) return;
    const turnId = this.nextResponseTurnId ?? this.currentTurnId;
    if (turnId && this.turns.has(turnId)) this.responseTurns.set(responseId, turnId);
    this.nextResponseTurnId = null;
    this.activeResponses.add(responseId);
  }

  queueToolCall(toolCall: RealtimeToolCall) {
    if (!toolCall.responseId || !toolCall.callId || this.toolCalls.has(toolCall.responseId)) return;
    this.toolCalls.set(toolCall.responseId, toolCall);
  }

  finishResponse(responseId: string, status: string): CompletedRealtimeResponse | null {
    this.activeResponses.delete(responseId);
    const turnId = this.responseTurns.get(responseId);
    const toolCall = this.toolCalls.get(responseId);
    this.toolCalls.delete(responseId);
    // Interrupting speech cancels the response, but a tool call that was already fully
    // issued is the user's earlier request and must not be lost.
    const usable = status === "completed" || (status === "cancelled" && Boolean(toolCall));
    if (!usable || !turnId) return null;
    const turn = this.turns.get(turnId);
    if (!turn) return null;
    this.answeredTurns.add(turnId);
    const completed = { responseId, turn, ...(toolCall ? { toolCall } : {}) };
    if (toolCall && !turn.inputTranscriptComplete) {
      this.waitingResponses.set(responseId, completed);
      return null;
    }
    return completed;
  }

  isWaitingForTranscript(responseId: string) {
    return this.waitingResponses.has(responseId);
  }

  takeCompletedResponseForTurn(turnId: string) {
    for (const [responseId, response] of this.waitingResponses) {
      if (response.turn.id !== turnId) continue;
      if (!response.turn.inputTranscriptComplete) return null;
      this.waitingResponses.delete(responseId);
      return response;
    }
    return null;
  }

  expireWaitingResponse(responseId: string) {
    const response = this.waitingResponses.get(responseId) ?? null;
    this.waitingResponses.delete(responseId);
    return response;
  }

  getTurnForResponse(responseId: string) {
    const turnId = this.responseTurns.get(responseId);
    return turnId ? this.turns.get(turnId) ?? null : null;
  }

  setAssistantTranscript(responseId: string, text: string) {
    const turnId = this.responseTurns.get(responseId);
    const turn = turnId ? this.turns.get(turnId) : undefined;
    if (turn) turn.assistantText = text.trim();
    return turn ?? null;
  }

  activeResponseForTurn(turnId: string) {
    for (const responseId of this.activeResponses) {
      if (this.responseTurns.get(responseId) === turnId) return responseId;
    }
    return null;
  }

  isCurrentTurn(turnId: string) {
    return this.currentTurnId === turnId;
  }

  hasActiveResponse() {
    return this.activeResponses.size > 0;
  }

  /** True once a later turn that isn't noise has started, so this result shouldn't be spoken over it. */
  isSuperseded(turnId: string) {
    const turns = [...this.turns.values()];
    const index = turns.findIndex(turn => turn.id === turnId);
    return turns.slice(index + 1).some(turn => !turn.discarded);
  }

  /** A pause can split one sentence in two; keep earlier fragments that never got a response. */
  requestText(turnId: string) {
    const turns = [...this.turns.values()];
    let index = turns.findIndex(turn => turn.id === turnId);
    if (index < 0) return "";
    const parts = [turns[index].text];
    while (--index >= 0 && parts.length < 3 && !this.answeredTurns.has(turns[index].id)) {
      if (!turns[index].discarded && turns[index].text) parts.unshift(turns[index].text);
    }
    return parts.join(" ");
  }

  claimTurn(turnId: string) {
    if (this.claimedTurns.has(turnId)) return false;
    this.claimedTurns.add(turnId);
    this.trim();
    return true;
  }

  claimReply(turnId: string) {
    if (this.repliedTurns.has(turnId)) return false;
    this.repliedTurns.add(turnId);
    this.trim();
    return true;
  }

  private trim() {
    while (this.turns.size > 100) {
      const oldest = this.turns.keys().next().value;
      if (!oldest) break;
      this.turns.delete(oldest);
      this.claimedTurns.delete(oldest);
      this.repliedTurns.delete(oldest);
      this.answeredTurns.delete(oldest);
      for (const [itemId, turnId] of this.itemTurns) {
        if (turnId === oldest) this.itemTurns.delete(itemId);
      }
      for (const [responseId, turnId] of this.responseTurns) {
        if (turnId === oldest) this.responseTurns.delete(responseId);
      }
      for (const [responseId, response] of this.waitingResponses) {
        if (response.turn.id === oldest) this.waitingResponses.delete(responseId);
      }
    }
  }
}
