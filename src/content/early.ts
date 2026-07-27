// File: src/content/early.ts
// document_start bootstrap — optimistic FOUC shield, then fast settings gate.
// Eligibility + enable/exclude policy live in page-policy.ts; orchestration in early-bootstrap.ts.
import { runEarlyBootstrap } from "./early-bootstrap";

runEarlyBootstrap();
