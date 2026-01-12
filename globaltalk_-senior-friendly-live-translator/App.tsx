
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { GoogleGenAI, Modality, LiveServerMessage } from '@google/genai';
import { SessionState, SpeakerRole, Transcription } from './types';
import { encode, decode, decodeAudioData } from './utils/audioUtils';

const MODEL_NAME = 'gemini-2.5-flash-native-audio-preview-12-2025';

const App: React.FC = () => {
  const [sessionState, setSessionState] = useState<SessionState>(SessionState.IDLE);
  const [activeSpeaker, setActiveSpeaker] = useState<SpeakerRole | null>(null);
  const [transcriptions, setTranscriptions] = useState<Transcription[]>([]);
  const [currentTranscription, setCurrentTranscription] = useState<{user: string, model: string}>({ user: '', model: '' });
  
  // Audio context refs
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const sessionRef = useRef<any>(null);
  const nextStartTimeRef = useRef<number>(0);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const micStreamRef = useRef<MediaStream | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);

  // Auto-scroll transcription
  const scrollRefOther = useRef<HTMLDivElement>(null);
  const scrollRefMe = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRefOther.current) scrollRefOther.current.scrollTop = scrollRefOther.current.scrollHeight;
    if (scrollRefMe.current) scrollRefMe.current.scrollTop = scrollRefMe.current.scrollHeight;
  }, [transcriptions, currentTranscription]);

  const stopAudioOutput = () => {
    sourcesRef.current.forEach(source => {
      try { source.stop(); } catch (e) {}
    });
    sourcesRef.current.clear();
    nextStartTimeRef.current = 0;
  };

  const startSession = async () => {
    if (sessionRef.current) return;
    
    setSessionState(SessionState.CONNECTING);
    try {
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY || '' });
      
      inputAudioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      outputAudioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });

      const session = await ai.live.connect({
        model: MODEL_NAME,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          },
          systemInstruction: `You are a bidirectional real-time travel translator. 
            When you hear Korean, respond ONLY with the English translation in audio. 
            When you hear English, respond ONLY with the Korean translation in audio. 
            Do not add conversational filler unless it's part of the translation.
            Provide accurate transcriptions for both input and output.`,
          outputAudioTranscription: {},
          inputAudioTranscription: {},
        },
        callbacks: {
          onopen: () => {
            console.log('Gemini Live session opened');
            setSessionState(SessionState.ACTIVE);
          },
          onmessage: async (message: LiveServerMessage) => {
            // Handle Transcriptions
            if (message.serverContent?.outputTranscription) {
              setCurrentTranscription(prev => ({ ...prev, model: prev.model + message.serverContent!.outputTranscription!.text }));
            } else if (message.serverContent?.inputTranscription) {
              setCurrentTranscription(prev => ({ ...prev, user: prev.user + message.serverContent!.inputTranscription!.text }));
            }

            if (message.serverContent?.turnComplete) {
              setTranscriptions(prev => [
                ...prev, 
                { role: 'user', text: currentTranscription.user, lang: activeSpeaker === SpeakerRole.ME ? 'ko' : 'en' },
                { role: 'model', text: currentTranscription.model, lang: activeSpeaker === SpeakerRole.ME ? 'en' : 'ko' }
              ]);
              setCurrentTranscription({ user: '', model: '' });
            }

            // Handle Audio Output
            const base64Audio = message.serverContent?.modelTurn?.parts[0]?.inlineData?.data;
            if (base64Audio && outputAudioCtxRef.current) {
              const ctx = outputAudioCtxRef.current;
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);
              
              const audioBuffer = await decodeAudioData(decode(base64Audio), ctx, 24000, 1);
              const source = ctx.createBufferSource();
              source.buffer = audioBuffer;
              source.connect(ctx.destination);
              source.onended = () => sourcesRef.current.delete(source);
              
              source.start(nextStartTimeRef.current);
              nextStartTimeRef.current += audioBuffer.duration;
              sourcesRef.current.add(source);
            }

            if (message.serverContent?.interrupted) {
              stopAudioOutput();
            }
          },
          onerror: (e) => {
            console.error('Session error:', e);
            setSessionState(SessionState.ERROR);
          },
          onclose: () => {
            console.log('Session closed');
            setSessionState(SessionState.IDLE);
            sessionRef.current = null;
          }
        }
      });

      sessionRef.current = session;
    } catch (error) {
      console.error('Failed to start session:', error);
      setSessionState(SessionState.ERROR);
    }
  };

  const startMic = async () => {
    if (!micStreamRef.current) {
      micStreamRef.current = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    
    if (inputAudioCtxRef.current && micStreamRef.current) {
      const source = inputAudioCtxRef.current.createMediaStreamSource(micStreamRef.current);
      const processor = inputAudioCtxRef.current.createScriptProcessor(4096, 1, 1);
      
      processor.onaudioprocess = (e) => {
        if (sessionRef.current && activeSpeaker !== null) {
          const inputData = e.inputBuffer.getChannelData(0);
          const l = inputData.length;
          const int16 = new Int16Array(l);
          for (let i = 0; i < l; i++) {
            int16[i] = inputData[i] * 32768;
          }
          const pcmData = encode(new Uint8Array(int16.buffer));
          sessionRef.current.sendRealtimeInput({
            media: { data: pcmData, mimeType: 'audio/pcm;rate=16000' }
          });
        }
      };

      source.connect(processor);
      processor.connect(inputAudioCtxRef.current.destination);
      scriptProcessorRef.current = processor;
    }
  };

  const stopMic = () => {
    if (scriptProcessorRef.current) {
      scriptProcessorRef.current.disconnect();
      scriptProcessorRef.current = null;
    }
  };

  const handleSpeakerAction = async (role: SpeakerRole) => {
    if (sessionState !== SessionState.ACTIVE) {
      await startSession();
    }

    if (activeSpeaker === role) {
      // Toggle off
      setActiveSpeaker(null);
      stopMic();
    } else {
      // Toggle on or switch
      stopAudioOutput(); // Stop any current translations playing
      setActiveSpeaker(role);
      await startMic();
    }
  };

  // Helper to render transcription lines
  const renderTranscripts = (role: SpeakerRole) => {
    // Only show relevant language messages in each pane
    // Top (Other): Shows English input and Korean output
    // Bottom (Me): Shows Korean input and English output
    const relevant = transcriptions.filter(t => {
      if (role === SpeakerRole.OTHER) return t.lang === 'en' || (t.role === 'model' && t.lang === 'ko');
      return t.lang === 'ko' || (t.role === 'model' && t.lang === 'en');
    });

    return (
      <div className="flex flex-col gap-4 p-4">
        {relevant.map((t, i) => (
          <div key={i} className={`flex ${t.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[85%] rounded-3xl px-6 py-4 shadow-sm text-2xl lg:text-3xl font-medium ${
              t.role === 'user' 
                ? (role === SpeakerRole.ME ? 'bg-blue-600 text-white' : 'bg-red-600 text-white')
                : 'bg-white text-gray-800 border-2 border-gray-100'
            }`}>
              {t.text}
            </div>
          </div>
        ))}
        {activeSpeaker === role && currentTranscription.user && (
           <div className="flex justify-end opacity-60">
             <div className={`max-w-[85%] rounded-3xl px-6 py-4 text-2xl lg:text-3xl italic ${role === SpeakerRole.ME ? 'bg-blue-400 text-white' : 'bg-red-400 text-white'}`}>
               {currentTranscription.user}...
             </div>
           </div>
        )}
        {activeSpeaker === role && currentTranscription.model && (
           <div className="flex justify-start opacity-60">
             <div className="max-w-[85%] rounded-3xl px-6 py-4 text-2xl lg:text-3xl italic bg-gray-200 text-gray-700">
               {currentTranscription.model}...
             </div>
           </div>
        )}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 flex flex-col bg-gray-100 overflow-hidden">
      
      {/* Top Section: OTHER (ENGLISH) */}
      <div className={`relative flex-1 flex flex-col transition-all duration-300 ${activeSpeaker === SpeakerRole.OTHER ? 'bg-red-50' : 'bg-white'}`}>
        <div className="absolute top-4 left-0 right-0 flex justify-center z-10">
          <span className="bg-red-600 text-white px-6 py-2 rounded-full font-bold text-xl uppercase tracking-wider shadow-md">
            OTHER (English)
          </span>
        </div>
        
        <div ref={scrollRefOther} className="flex-1 overflow-y-auto pt-16 pb-24 scroll-smooth">
          {renderTranscripts(SpeakerRole.OTHER)}
        </div>

        <div className="absolute bottom-6 left-0 right-0 flex justify-center px-4 pointer-events-none">
          <button 
            onClick={() => handleSpeakerAction(SpeakerRole.OTHER)}
            className={`pointer-events-auto flex items-center justify-center w-24 h-24 lg:w-32 lg:h-32 rounded-full shadow-2xl transform transition-all active:scale-95 ${
              activeSpeaker === SpeakerRole.OTHER 
                ? 'bg-red-600 ring-8 ring-red-200 animate-pulse' 
                : 'bg-red-500 hover:bg-red-600'
            }`}
          >
            <svg className="w-12 h-12 lg:w-16 lg:h-16 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              {activeSpeaker === SpeakerRole.OTHER ? (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
              )}
            </svg>
          </button>
        </div>
      </div>

      {/* Divider */}
      <div className="h-1 bg-gray-300 shadow-inner z-20"></div>

      {/* Bottom Section: ME (KOREAN) */}
      <div className={`relative flex-1 flex flex-col transition-all duration-300 ${activeSpeaker === SpeakerRole.ME ? 'bg-blue-50' : 'bg-white'}`}>
        <div className="absolute top-4 left-0 right-0 flex justify-center z-10">
          <span className="bg-blue-600 text-white px-6 py-2 rounded-full font-bold text-xl uppercase tracking-wider shadow-md">
            ME (한국어)
          </span>
        </div>

        <div ref={scrollRefMe} className="flex-1 overflow-y-auto pt-16 pb-24 scroll-smooth">
          {renderTranscripts(SpeakerRole.ME)}
        </div>

        <div className="absolute bottom-6 left-0 right-0 flex justify-center px-4 pointer-events-none">
          <button 
            onClick={() => handleSpeakerAction(SpeakerRole.ME)}
            className={`pointer-events-auto flex items-center justify-center w-24 h-24 lg:w-32 lg:h-32 rounded-full shadow-2xl transform transition-all active:scale-95 ${
              activeSpeaker === SpeakerRole.ME 
                ? 'bg-blue-600 ring-8 ring-blue-200 animate-pulse' 
                : 'bg-blue-500 hover:bg-blue-600'
            }`}
          >
            <svg className="w-12 h-12 lg:w-16 lg:h-16 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              {activeSpeaker === SpeakerRole.ME ? (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
              )}
            </svg>
          </button>
        </div>
      </div>

      {/* Connectivity Status Overlay */}
      {sessionState !== SessionState.ACTIVE && (
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-30">
          <div className="bg-black/80 text-white px-10 py-6 rounded-3xl shadow-2xl flex flex-col items-center gap-4 border border-white/20 backdrop-blur-md">
            {sessionState === SessionState.IDLE ? (
              <>
                <div className="text-2xl font-bold">통역 준비됨</div>
                <button 
                  onClick={startSession}
                  className="bg-green-500 hover:bg-green-600 px-8 py-3 rounded-xl font-bold text-xl active:scale-95 transition-transform"
                >
                  시작하기
                </button>
              </>
            ) : sessionState === SessionState.CONNECTING ? (
              <>
                <div className="w-12 h-12 border-4 border-white/30 border-t-white rounded-full animate-spin"></div>
                <div className="text-xl font-medium">연결 중...</div>
              </>
            ) : (
              <>
                <div className="text-red-400 font-bold text-xl">오류가 발생했습니다</div>
                <button 
                  onClick={() => window.location.reload()}
                  className="bg-white/20 hover:bg-white/30 px-6 py-2 rounded-lg"
                >
                  재시도
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default App;
