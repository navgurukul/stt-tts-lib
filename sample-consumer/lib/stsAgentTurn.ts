import type { TextToSpeechControls } from "speech-to-speech";
import type { LogLevel } from "../context/LogContext";

export type ChatTurn = { role: "user" | "assistant"; content: string };

export async function runStsAgentTurn(options: {
  userText: string;
  apiEndpoint: string;
  apiKey: string;
  model: string;
  chatHistory: ChatTurn[];
  tts: TextToSpeechControls;
  log: (message: string, level?: LogLevel) => void;
  onReply: (reply: string) => void;
}): Promise<void> {
  const { userText, apiEndpoint, apiKey, model, chatHistory, tts, log, onReply } =
    options;

  if (!tts.isReady()) {
    log("✗ TTS not ready for agent reply", "error");
    return;
  }

  chatHistory.push({ role: "user", content: userText });

  try {
    log("🤔 Calling LLM (consumer)...", "info");
    const response = await fetch(apiEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content:
              "You are a helpful voice assistant. Keep responses concise (2-3 sentences).",
          },
          ...chatHistory,
        ],
        stream: false,
      }),
    });

    if (!response.ok) {
      throw new Error(`LLM failed (${response.status})`);
    }

    const data = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const reply =
      data.choices?.[0]?.message?.content?.trim() ||
      "Sorry, I could not process that.";

    chatHistory.push({ role: "assistant", content: reply });
    if (chatHistory.length > 20) {
      chatHistory.splice(0, chatHistory.length - 20);
    }

    onReply(reply);
    log(`🤖 Agent: "${reply}"`, "success");
    await tts.speakSentences(reply);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(
      `✗ Agent turn failed: ${message}. Is server/ running (8787) and apiEndpoint same-origin (/llm/v1/chat/completions)?`,
      "error",
    );
  }
}
