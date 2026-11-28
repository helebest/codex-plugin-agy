import type {
  ClientInfo,
  InitializeCapabilities as RawInitializeCapabilities,
  InitializeParams as RawInitializeParams,
  InitializeResponse,
  ServerNotification
} from "../../.generated/app-server-types/index.js";
import type {
  ConfigReadParams,
  ConfigReadResponse,
  GetAccountParams,
  GetAccountResponse,
  ReviewStartParams,
  ReviewStartResponse,
  ReviewTarget,
  Thread,
  ThreadCompactStartParams,
  ThreadCompactStartResponse,
  ThreadItem,
  ThreadListParams,
  ThreadListResponse,
  ThreadReadParams,
  ThreadReadResponse,
  ThreadResumeParams as RawThreadResumeParams,
  ThreadResumeResponse,
  ThreadSetNameParams,
  ThreadSetNameResponse,
  ThreadStartParams as RawThreadStartParams,
  ThreadStartResponse,
  Turn,
  TurnInterruptParams,
  TurnInterruptResponse,
  TurnStartParams,
  TurnStartResponse,
  UserInput
} from "../../.generated/app-server-types/v2/index.js";

export type {
  ClientInfo,
  ConfigReadParams,
  ConfigReadResponse,
  GetAccountParams,
  GetAccountResponse,
  InitializeResponse,
  ReviewTarget,
  Thread,
  ThreadCompactStartParams,
  ThreadCompactStartResponse,
  ThreadItem,
  ThreadListParams,
  ThreadReadParams,
  ThreadReadResponse,
  Turn,
  TurnInterruptParams,
  TurnStartParams,
  UserInput
};

export type InitializeCapabilities = Partial<RawInitializeCapabilities> & {
  experimentalApi: boolean;
  optOutNotificationMethods?: string[] | null;
};
export type InitializeParams = Omit<RawInitializeParams, "capabilities"> & {
  capabilities?: InitializeCapabilities | null;
};
export type SyntheticTurnError = {
  message: string;
  codexErrorInfo: null;
  additionalDetails: null;
};
export type SyntheticTurn = Pick<Turn, "id" | "status" | "items"> &
  Partial<Omit<Turn, "id" | "status" | "items" | "error">> & {
    error: SyntheticTurnError | null;
  };
export type ThreadStartParams = Omit<RawThreadStartParams, "persistExtendedHistory">;
export type ThreadResumeParams = Omit<RawThreadResumeParams, "persistExtendedHistory">;

export interface CodexAppServerClientOptions {
  env?: NodeJS.ProcessEnv;
  clientInfo?: ClientInfo;
  capabilities?: InitializeCapabilities;
  brokerEndpoint?: string;
  brokerToken?: string | null;
  disableBroker?: boolean;
  reuseExistingBroker?: boolean;
}

export interface AppServerMethodMap {
  initialize: { params: InitializeParams; result: InitializeResponse };
  "account/read": { params: GetAccountParams; result: GetAccountResponse };
  "config/read": { params: ConfigReadParams; result: ConfigReadResponse };
  "thread/start": { params: ThreadStartParams; result: ThreadStartResponse };
  "thread/resume": { params: ThreadResumeParams; result: ThreadResumeResponse };
  "thread/name/set": { params: ThreadSetNameParams; result: ThreadSetNameResponse };
  "thread/list": { params: ThreadListParams; result: ThreadListResponse };
  "thread/read": { params: ThreadReadParams; result: ThreadReadResponse };
  "thread/compact/start": { params: ThreadCompactStartParams; result: ThreadCompactStartResponse };
  "review/start": { params: ReviewStartParams; result: ReviewStartResponse };
  "turn/start": { params: TurnStartParams; result: TurnStartResponse };
  "turn/interrupt": { params: TurnInterruptParams; result: TurnInterruptResponse };
}

export type AppServerMethod = keyof AppServerMethodMap;
export type AppServerRequestParams<M extends AppServerMethod> = AppServerMethodMap[M]["params"];
export type AppServerResponse<M extends AppServerMethod> = AppServerMethodMap[M]["result"];
export type AppServerNotification = ServerNotification;
export type AppServerNotificationHandler = (message: AppServerNotification) => void;

export interface AppServerClient {
  cwd: string;
  stderr: string;
  closed: boolean;
  exitResolved: boolean;
  exitError: Error | null;
  transport: string;
  notificationHandler: AppServerNotificationHandler | null;
  setNotificationHandler(handler: AppServerNotificationHandler | null): void;
  onExit(listener: (error: Error) => void): () => void;
  request<M extends AppServerMethod>(method: M, params: AppServerRequestParams<M>): Promise<AppServerResponse<M>>;
  notify(method: string, params?: unknown): void;
  close(): Promise<void>;
}
