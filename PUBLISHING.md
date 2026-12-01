# npm publication

Every commit on `main` that passes the tests is published as
`@replikativ/zstd@0.1.<commit count>`:

1. The `pack` job builds the tarball once.
2. `npm-publish` publishes exactly that tarball.
3. `github-release` attaches it to a GitHub release `v0.1.<commit count>`.

Publishing uses npm trusted publishing (OIDC): CircleCI exchanges its job
identity for a short-lived npm token, so there is no long-lived `NPM_TOKEN`.

This follows Datahike's setup (`datahike/npm-package/PUBLISHING.md`).

## One-time setup

1. **The npm scope.** The package is scoped, so the `replikativ` organization
   must exist on npmjs.com. Create it (free for public packages) if needed.
2. **The first version.** Trusted publishing is configured on an existing
   package, so publish one version manually. Run this from a clean checkout of
   `main` while logged in as a member of the organization:

   ```bash
   npm version --no-git-tag-version 0.1.$(git rev-list --count HEAD)
   npm publish --access public
   git checkout package.json
   ```

3. **The CircleCI context.** In **Organization Settings > Contexts**, create an
   empty context named `npm-publish-zstd`. Do not add a token. Restrict it to
   the zstd-js project with this expression:

   ```text
   pipeline.git.branch == "main" and not job.ssh.enabled and not (pipeline.config_source starts-with "api")
   ```

4. **The trusted publisher.** On npmjs.com, open
   **@replikativ/zstd > Settings > Trusted Publisher** and choose **CircleCI**.
   Enter the organization, project and pipeline definition IDs, the VCS origin
   `github.com/replikativ/zstd-js`, the `npm-publish-zstd` context ID, and allow
   `npm publish`. The CLI equivalent is:

   ```bash
   npm trust circleci @replikativ/zstd \
     --org-id <organization-uuid> \
     --project-id <project-uuid> \
     --pipeline-definition-id <pipeline-definition-uuid> \
     --vcs-origin github.com/replikativ/zstd-js \
     --context-id <context-uuid> \
     --allow-publish
   ```

5. **The GitHub token.** The `github-release` job uses the existing
   `github-token` context (`GITHUB_TOKEN`).

Trusted publishing needs Node 22.14 or newer and npm 11.5.1 or newer, which the
`npm-publish` job installs.

## Reruns

`npm-publish` skips a version that is already on npm, and `github-release` skips
a tag that already exists. A rerun therefore never replaces a published
artifact.

## Local checks

```bash
npm test
npm pack --dry-run
```
