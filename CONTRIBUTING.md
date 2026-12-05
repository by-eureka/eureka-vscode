# Working on Eureka for VS Code

Start feature branches from `dev`, track changes in issues, and target pull requests at `dev`. Merge after the required checks pass. Stable promotions require explicit approval. Keep the unreleased extension at 0.1.0 and identify a build by its commit and SHA256SUMS.

The Eureka harness has its own repository and release process. Work here must use an isolated runtime checkout and separate development image tags. Preserve existing checkouts and packages used by active runs.
