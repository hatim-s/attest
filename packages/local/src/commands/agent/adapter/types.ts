import type { MappedCliMapping } from '@tasdiq/contracts';
import type * as Effect from 'effect/Effect';
import type { AgentResource, JsonValue } from '@tasdiq/contracts';
import type { StoredCaseExecution } from '@tasdiq/core';
import type {
  BackgroundAgentResource,
  CallbackAgentResource,
  HttpAgentResource,
  JsonlBridgeAgentResource,
  NativeAgentTarget,
  StreamAgentResource,
  WebSocketAgentResource,
} from '@tasdiq/executor';

type NativeAgentTestOptions = {
  agent: AgentResource;
  input: JsonValue;
  onProgress?: (message: string) => void;
  onExecution?: (execution: StoredCaseExecution) => Effect.Effect<void, Error>;
  projectRoot: string;
  runId?: string;
  signal?: AbortSignal;
};

/** Header and query values of one request template after its secret references were read. */
type ResolvedRequestValues = { headers: Record<string, string>; query: Record<string, string> };

type ResolvedNativeAgent =
  | {
      kind: 'direct';
      env?: Record<string, string>;
      headers?: Record<string, string>;
      missingScriptPosition?: number;
      secrets: string[];
      target: NativeAgentTarget;
    }
  | {
      argv: readonly [string, ...string[]];
      cwd?: string;
      env: Record<string, string>;
      kind: 'vercel_sandbox';
      mapping?: MappedCliMapping;
      sandbox: NonNullable<Extract<AgentResource['transport'], { kind: 'native_cli' }>['sandbox']>;
      secrets: string[];
    }
  | {
      agent: BackgroundAgentResource;
      cwd: string;
      env: Record<string, string>;
      invokeHeaders: Record<string, string>;
      invokeQuery: Record<string, string>;
      kind: 'background';
      secrets: string[];
      shutdownHeaders: Record<string, string>;
      shutdownQuery: Record<string, string>;
    }
  | {
      agent: JsonlBridgeAgentResource;
      cwd: string;
      env: Record<string, string>;
      kind: 'jsonl_bridge';
      secrets: string[];
    }
  | {
      agent: HttpAgentResource;
      headers: Record<string, string>;
      kind: 'mapped_http';
      query: Record<string, string>;
      secrets: string[];
    }
  | {
      agent: StreamAgentResource;
      headers: Record<string, string>;
      kind: 'stream';
      query: Record<string, string>;
      secrets: string[];
    }
  | {
      agent: CallbackAgentResource;
      artifactFetch?: ResolvedRequestValues;
      kind: 'callback';
      secrets: string[];
      traceFetch?: ResolvedRequestValues;
      trigger: ResolvedRequestValues;
    }
  | {
      agent: WebSocketAgentResource;
      headers: Record<string, string>;
      kind: 'websocket';
      secrets: string[];
    };

export { type NativeAgentTestOptions, type ResolvedNativeAgent };
