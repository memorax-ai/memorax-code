type WorkerEnvironment = Record<string, string | undefined>;
type WorkerContext = { kind: "repo-memory"; jobId: string; runId: string };
export declare function readRepoMemoryJobWorkerContext(env?: WorkerEnvironment): WorkerContext | undefined;
export declare function isRepoMemoryJobWorker(env?: WorkerEnvironment): boolean;
export declare function repoMemoryJobWorkerEnv(input: Pick<WorkerContext, "jobId" | "runId">, env?: WorkerEnvironment): WorkerEnvironment;
