# Prove the two declarations in Demo.lean

Open this folder as a Lake project. The [proof target configuration](.eureka/project.json) already names `Demo.add_comm_nat` and `Demo.two_mul_eq`. Both start with a proof hole in [Demo.lean](Demo.lean).

1. [Install the extension](../../README.md#install) on the machine where the project opens. This project uses Lean core without external packages.
2. [Set up the runtime and model](../../docs/setup.md). Open `Demo.lean` and run **Eureka: Run Workflow on Current File**.
3. Choose `autoprove` and enter “Complete both proofs without changing their statements.” Look for a verified candidate whose diff replaces the two holes.
4. [Review, accept and undo the changes](../../docs/runs.md#review-accept-and-undo).
