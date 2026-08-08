import { acquireVestigeReference, releaseVestigeReference } from "../vestige/manager";

type ExitRegistrar = { once(event: "exit", listener: () => void): unknown };
type ReferenceOperations = { acquire(name: string): void; release(name: string): void };

export function retainVestigeReferenceUntilExit(
  name: string,
  exitRegistrar: ExitRegistrar = process,
  references: ReferenceOperations = { acquire: acquireVestigeReference, release: releaseVestigeReference },
): () => void {
  references.acquire(name);
  let retained = true;
  const release = () => {
    if (!retained) return;
    retained = false;
    references.release(name);
  };
  exitRegistrar.once("exit", release);
  return release;
}
