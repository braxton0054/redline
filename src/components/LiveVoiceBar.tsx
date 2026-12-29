import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, PhoneOff, VolumeX } from 'lucide-react';
import { apiRequest } from '../lib/api';
import {
  PcmPlaybackQueue,
  downsampleTo16kPcmBase64,
  stripCodeForSpeech,
} from '../lib/audioPcm';
import type { AgentKind, ApiError, LiveTokenResponse } from '../shared/types';

export interface VoiceTaskResult {
  status: 'done' | 'stopped' | 'error';
  text: string;
  error?: string | null;
}

interface TranscriptEntry {
  id: string;
  speaker: 'you' | 'voice' | 'task';
  text: string;
}

interface LiveVoiceBarProps {
  project: string;
  agent: AgentKind;
  disabled?: boolean;
  onRunTask: (task: string) => Promise<VoiceTaskResult>;
  onUnauthorized: () => void;
}

type VoicePhase = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';

export function LiveVoiceBar({
  project,
  agent,
  disabled = false,
  onRunTask,
  onUnauthorized,
}: LiveVoiceBarProps) {
  const [active, setActive] = useState(false);
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [muted, setMuted] = useState(false);
  const [taskRunning, setTaskRunning] = useState(false);
  const [modelName, setModelName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const playbackRef = useRef<PcmPlaybackQueue | null>(null);
  const mutedRef = useRef(false);
  const speakingRef = useRef(false);
  const onRunTaskRef = useRef(onRunTask);

  useEffect(() => {
    onRunTaskRef.current = onRunTask;
  }, [onRunTask]);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  const appendTranscript = useCallback((speaker: TranscriptEntry['speaker'], chunk: string) => {
    const trimmed = chunk;
    if (!trimmed) return;
    setTranscript((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.speaker === speaker && speaker !== 'task') {
        const updated = [...prev];
        updated[updated.length - 1] = {
          ...last,
          text: `${last.text}${trimmed}`.slice(-1200),
        };
        return updated;
      }
      return [
        ...prev.slice(-24),
        {
          id: `${speaker}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          speaker,
          text: trimmed.trimStart(),
        },
      ];
    });
  }, []);

  const cleanupSession = useCallback(() => {
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      try {
        processorRef.current.disconnect();
      } catch {
        // Ignore
      }
      processorRef.current = null;
    }
    if (sourceNodeRef.current) {
      try {
        sourceNodeRef.current.disconnect();
      } catch {
        // Ignore
      }
      sourceNodeRef.current = null;
    }
    if (inputCtxRef.current) {
      if (inputCtxRef.current.state !== 'closed') {
        void inputCtxRef.current.close().catch(() => undefined);
      }
      inputCtxRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }
    if (playbackRef.current) {
      playbackRef.current.close();
      playbackRef.current = null;
    }
    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      try {
        ws.close();
      } catch {
        // Ignore
      }
    }
    speakingRef.current = false;
    setTaskRunning(false);
  }, []);

  useEffect(() => {
    return () => {
      cleanupSession();
    };
  }, [cleanupSession]);

  const stopVoice = useCallback(() => {
    cleanupSession();
    setActive(false);
    setPhase('idle');
    setMuted(false);
  }, [cleanupSession]);

  const handleInterrupt = useCallback(() => {
    playbackRef.current?.interrupt();
    setPhase('listening');
  }, []);

  const startMicCapture = useCallback(async (ws: WebSocket) => {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access is not available in this browser (HTTPS required on phones).');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    mediaStreamRef.current = stream;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    let inputCtx: AudioContext;
    try {
      inputCtx = new AudioCtx({ sampleRate: 16000 });
    } catch {
      inputCtx = new AudioCtx();
    }
    inputCtxRef.current = inputCtx;
    if (inputCtx.state === 'suspended') {
      await inputCtx.resume();
    }

    const source = inputCtx.createMediaStreamSource(stream);
    sourceNodeRef.current = source;

    const processor = inputCtx.createScriptProcessor(4096, 1, 1);
    processorRef.current = processor;

    processor.onaudioprocess = (event) => {
      if (mutedRef.current || ws.readyState !== WebSocket.OPEN) return;
      const pcmBase64 = downsampleTo16kPcmBase64(
        event.inputBuffer.getChannelData(0),
        inputCtx.sampleRate
      );
      ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              data: pcmBase64,
              mimeType: 'audio/pcm;rate=16000',
            },
          },
        })
      );
    };

    source.connect(processor);
    // Keep ScriptProcessor alive without echoing mic audio back through speakers.
    const silentGain = inputCtx.createGain();
    silentGain.gain.value = 0;
    processor.connect(silentGain);
    silentGain.connect(inputCtx.destination);
  }, []);

  const startVoice = useCallback(async () => {
    if (active || disabled) return;
    if (!project) {
      setError('Select a project folder before starting voice mode.');
      return;
    }

    cleanupSession();
    setError(null);
    setTranscript([]);
    setMuted(false);
    setActive(true);
    setPhase('connecting');

    // Warm up playback AudioContext synchronously inside the user gesture (required on mobile Safari).
    const playback = new PcmPlaybackQueue((isSpeaking) => {
      speakingRef.current = isSpeaking;
      setPhase((prev) => {
        if (prev === 'error' || prev === 'idle' || prev === 'connecting') return prev;
        return isSpeaking ? 'speaking' : 'listening';
      });
    });
    playback.ensureContext();
    playbackRef.current = playback;

    let tokenData: LiveTokenResponse;
    try {
      tokenData = await apiRequest<LiveTokenResponse>('/api/live/token', {
        method: 'POST',
        body: { project, agent },
      });
    } catch (err) {
      cleanupSession();
      setActive(false);
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setPhase('error');
      setError(apiErr.error || 'Could not start Gemini Live voice session.');
      return;
    }

    setModelName(tokenData.model.replace(/^models\//, ''));

    // Connect directly using only the single-use ephemeral token; no API key ever enters the browser.
    const ws = new WebSocket(tokenData.wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          setup: {
            model: tokenData.model,
            generationConfig: {
              responseModalities: ['AUDIO'],
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
        })
      );
    };

    ws.onmessage = async (event) => {
      if (wsRef.current !== ws) return;
      let rawText: string;
      if (typeof event.data === 'string') {
        rawText = event.data;
      } else if (event.data instanceof Blob) {
        rawText = await event.data.text();
      } else {
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.setupComplete !== undefined) {
        try {
          await startMicCapture(ws);
          setPhase('listening');
        } catch (micErr) {
          cleanupSession();
          setPhase('error');
          setError(micErr instanceof Error ? micErr.message : 'Microphone access denied.');
        }
        return;
      }

      const serverContent =
        msg.serverContent && typeof msg.serverContent === 'object'
          ? (msg.serverContent as Record<string, unknown>)
          : null;

      if (serverContent) {
        if (serverContent.interrupted === true) {
          playbackRef.current?.interrupt();
          setPhase('listening');
        }

        const inputTr =
          serverContent.inputTranscription && typeof serverContent.inputTranscription === 'object'
            ? (serverContent.inputTranscription as Record<string, unknown>)
            : null;
        if (inputTr && typeof inputTr.text === 'string' && inputTr.text) {
          appendTranscript('you', inputTr.text);
        }

        const outputTr =
          serverContent.outputTranscription && typeof serverContent.outputTranscription === 'object'
            ? (serverContent.outputTranscription as Record<string, unknown>)
            : null;
        if (outputTr && typeof outputTr.text === 'string' && outputTr.text) {
          appendTranscript('voice', outputTr.text);
        }

        const modelTurn =
          serverContent.modelTurn && typeof serverContent.modelTurn === 'object'
            ? (serverContent.modelTurn as Record<string, unknown>)
            : null;
        const parts = modelTurn && Array.isArray(modelTurn.parts) ? modelTurn.parts : [];
        for (const part of parts) {
          if (part && typeof part === 'object') {
            const inlineData = (part as Record<string, unknown>).inlineData as
              | Record<string, unknown>
              | undefined;
            if (inlineData && typeof inlineData.data === 'string' && inlineData.data) {
              playbackRef.current?.enqueue(inlineData.data);
            }
          }
        }
      }

      const toolCall =
        msg.toolCall && typeof msg.toolCall === 'object'
          ? (msg.toolCall as Record<string, unknown>)
          : null;
      const functionCalls = toolCall && Array.isArray(toolCall.functionCalls) ? toolCall.functionCalls : [];

      for (const call of functionCalls) {
        if (!call || typeof call !== 'object') continue;
        const callObj = call as Record<string, unknown>;
        const callId = typeof callObj.id === 'string' ? callObj.id : '';
        const callName = typeof callObj.name === 'string' ? callObj.name : '';
        const args =
          callObj.args && typeof callObj.args === 'object'
            ? (callObj.args as Record<string, unknown>)
            : {};

        if (callName !== 'run_task') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                toolResponse: {
                  functionResponses: [
                    {
                      id: callId,
                      name: callName,
                      response: { error: `Unknown tool: ${callName}` },
                    },
                  ],
                },
              })
            );
          }
          continue;
        }

        const taskText = typeof args.task === 'string' ? args.task.trim() : '';
        if (!taskText) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                toolResponse: {
                  functionResponses: [
                    {
                      id: callId,
                      name: 'run_task',
                      response: { error: 'No task instruction was provided.' },
                    },
                  ],
                },
              })
            );
          }
          continue;
        }

        appendTranscript('task', `Started task: ${taskText}`);
        setTaskRunning(true);

        // Acknowledge immediately so Live says the task has started instead of hanging on long runs.
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              toolResponse: {
                functionResponses: [
                  {
                    id: callId,
                    name: 'run_task',
                    response: {
                      status: 'started',
                      message:
                        'The task has started in the main chat. Briefly tell the user it has started and that you will give a short summary when it finishes. Do not read code aloud.',
                    },
                  },
                ],
              },
            })
          );
        }

        // Dispatch through the exact same ChatView pipeline as typed messages.
        void onRunTaskRef.current(taskText).then((result) => {
          setTaskRunning(false);
          if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) {
            return;
          }

          if (result.status === 'error') {
            appendTranscript('task', `Task failed: ${result.error || 'Agent error'}`);
            ws.send(
              JSON.stringify({
                clientContent: {
                  turns: [
                    {
                      role: 'user',
                      parts: [
                        {
                          text: `The coding task failed: ${stripCodeForSpeech(
                            result.error || 'Unknown error.'
                          )}. Tell the user briefly in 1 sentence what went wrong. Do not read code aloud.`,
                        },
                      ],
                    },
                  ],
                  turnComplete: true,
                },
              })
            );
            return;
          }

          if (result.status === 'stopped') {
            appendTranscript('task', 'Task stopped.');
            ws.send(
              JSON.stringify({
                clientContent: {
                  turns: [
                    {
                      role: 'user',
                      parts: [
                        {
                          text: 'The user stopped the coding task. Acknowledge briefly in one sentence.',
                        },
                      ],
                    },
                  ],
                  turnComplete: true,
                },
              })
            );
            return;
          }

          const cleanSummary = stripCodeForSpeech(result.text || 'Task completed.');
          appendTranscript('task', 'Task finished.');
          ws.send(
            JSON.stringify({
              clientContent: {
                turns: [
                  {
                    role: 'user',
                    parts: [
                      {
                        text: `The coding task finished. Speak a short plain-language summary in 1 to 3 sentences. Do NOT read code, diffs, or long file paths aloud.\n\nReply context: ${cleanSummary}`,
                      },
                    ],
                  },
                ],
                turnComplete: true,
              },
            })
          );
        });
      }
    };

    ws.onerror = () => {
      if (wsRef.current !== ws) return;
      cleanupSession();
      setPhase('error');
      setError('Gemini Live connection failed. Check the configured Live model in Settings and verify your server API key.');
    };

    ws.onclose = (closeEvent) => {
      if (wsRef.current !== ws) return;
      cleanupSession();
      setActive(false);
      if (closeEvent.code !== 1000 && closeEvent.code !== 1005) {
        setPhase('error');
        setError(
          closeEvent.reason
            ? `Voice session closed: ${closeEvent.reason}`
            : `Voice session closed (code ${closeEvent.code}).`
        );
      } else {
        setPhase('idle');
      }
    };
  }, [active, agent, appendTranscript, cleanupSession, disabled, onUnauthorized, project, startMicCapture]);

  const statusLabel =
    phase === 'connecting'
      ? 'Connecting...'
      : muted
        ? 'Muted'
        : phase === 'speaking'
          ? 'Speaking'
          : taskRunning
            ? 'Listening · task running'
            : 'Listening';

  return (
    <div className="space-y-3">
      {!active ? (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void startVoice()}
            disabled={disabled || !project}
            aria-label="Start voice mode"
            className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#8B877E] bg-[#FCFBF8] px-4 text-sm font-medium text-[#1B1E24] transition-colors hover:border-[#D91E2A] hover:text-[#D91E2A] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Mic className="h-4 w-4" />
            Voice
          </button>
          {error && (
            <p role="alert" className="text-xs text-[#B91C1C]">
              {error}
            </p>
          )}
        </div>
      ) : (
        <div
          role="region"
          aria-label="Gemini Live voice session"
          className="border border-[#E3E0D8] bg-[#F5F3EE] p-4"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-sm font-semibold text-[#1B1E24]">{statusLabel}</p>
              <p className="mt-0.5 font-mono text-xs text-[#5C6370]">
                {modelName || 'gemini-4-live'} · {agent === 'agy' ? 'Antigravity' : 'OpenCode'} · {project}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {phase === 'speaking' && (
                <button
                  type="button"
                  onClick={handleInterrupt}
                  className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#8B877E] bg-[#FCFBF8] px-4 text-sm font-medium text-[#1B1E24] hover:bg-[#F5F3EE]"
                >
                  <VolumeX className="h-4 w-4" />
                  Interrupt
                </button>
              )}

              <button
                type="button"
                aria-pressed={muted}
                onClick={() => setMuted((m) => !m)}
                className={`inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border px-4 text-sm font-medium ${
                  muted
                    ? 'border-[#1B1E24] bg-[#1B1E24] text-white'
                    : 'border-[#8B877E] bg-[#FCFBF8] text-[#1B1E24] hover:bg-[#F5F3EE]'
                }`}
              >
                {muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                {muted ? 'Unmute' : 'Mute'}
              </button>

              <button
                type="button"
                onClick={stopVoice}
                className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#D91E2A] bg-[#FCFBF8] px-4 text-sm font-medium text-[#D91E2A] hover:bg-[#D91E2A]/5"
              >
                <PhoneOff className="h-4 w-4" />
                End
              </button>
            </div>
          </div>

          {transcript.length > 0 && (
            <div className="mt-3 max-h-40 space-y-1.5 overflow-y-auto border-t border-[#E3E0D8] pt-3 text-xs leading-5">
              {transcript.map((entry) => (
                <p key={entry.id} className="text-[#1B1E24]">
                  <span
                    className={`mr-2 font-semibold ${
                      entry.speaker === 'task'
                        ? 'text-[#D91E2A]'
                        : entry.speaker === 'you'
                          ? 'text-[#1B1E24]'
                          : 'text-[#525866]'
                    }`}
                  >
                    {entry.speaker === 'you'
                      ? 'You:'
                      : entry.speaker === 'voice'
                        ? 'Voice:'
                        : 'Task:'}
                  </span>
                  {entry.text}
                </p>
              ))}
            </div>
          )}

          {error && (
            <p role="alert" className="mt-3 border border-[#D91E2A]/30 bg-[#FCFBF8] px-3 py-2 text-xs text-[#B91C1C]">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
