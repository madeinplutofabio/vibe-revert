# @viberevert/policies-basic

> Default policy packs.

A private stub. It ships nothing and is not published to npm.

Part of [VibeRevert](https://github.com/madeinplutofabio/vibe-revert) — the safety belt for vibe coding.

**Status: private stub, and still a stub through 0.9.**

This package was once planned to carry named policy packs called
`basic/web-app`, `basic/secrets`, `basic/payments` and `basic/database`. Older
`viberevert init` profiles wrote those names into a `policies:` key. **Nothing
ever enforced them**, that key is now deprecated, and the profiles no longer
write it.

0.9 does not revive the idea, and the reason is a design decision rather than a
scheduling one. A rule set that applied by default would contradict VibeRevert's
zero-configuration guarantee, which is that with no scope and no policy declared,
no scope decision is invented. A rule set that applied only when named by
configuration is the plugin-host model that is out of scope before 1.0. There is
no third shape for a "default policy pack", so there is nothing here to build
yet.

The declarative rule surface that did ship is the `project_policy` key in
`.viberevert.yml`, documented in
[docs/project-policy-contract.md](https://github.com/madeinplutofabio/vibe-revert/blob/main/docs/project-policy-contract.md).
Worked examples live in `packages/core/test/fixtures/policies/`, as fixtures and
documentation rather than as a shipped package.

## License

Apache-2.0. See the repository [LICENSE](https://github.com/madeinplutofabio/vibe-revert/blob/main/LICENSE) and [NOTICE](https://github.com/madeinplutofabio/vibe-revert/blob/main/NOTICE).
