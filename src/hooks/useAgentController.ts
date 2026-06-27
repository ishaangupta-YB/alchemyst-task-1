'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AgentController,
  ConnectionState,
  type ControllerSnapshot,
} from '@/lib/controller';
import { emptyContextHistory } from '@/lib/context';

export function useAgentController(url: string): {
  snapshot: ControllerSnapshot;
  sendMessage: (content: string) => void;
  connect: () => void;
  disconnect: () => void;
} {
  const controllerRef = useRef<AgentController | null>(null);
  const [snapshot, setSnapshot] = useState<ControllerSnapshot>({
    status: 'idle',
    connectionState: ConnectionState.IDLE,
    streams: {},
    lastProcessedSeq: 0,
    contextHistory: emptyContextHistory(),
    traceEvents: [],
    timelineEntries: [],
  });

  useEffect(() => {
    const controller = new AgentController({
      url,
      onSnapshot: setSnapshot,
    });
    controllerRef.current = controller;

    return () => {
      controller.close();
      controllerRef.current = null;
    };
  }, [url]);

  const sendMessage = useCallback(
    (content: string) => controllerRef.current?.sendUserMessage(content),
    [],
  );
  const connect = useCallback(() => controllerRef.current?.connect(), []);
  const disconnect = useCallback(() => controllerRef.current?.close(), []);

  return {
    snapshot,
    sendMessage,
    connect,
    disconnect,
  };
}
