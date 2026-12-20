// Types for node-check.js, which stays JavaScript so that any Node can run it.
export declare const NODE_MAJOR: number;
export declare function tooOld(version: string): boolean;
export declare function refusal(version: string, argv: string[]): { exitCode: number; stream: "stdout" | "stderr"; text: string };
