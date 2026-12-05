# GitHub-first podcast path

Preparation only. Do not merge or release until the owner approves the selected release.

The workflow requests one authenticated `format=source-export` snapshot from TWK, then retrieves recorded upstream sources, writes and independently reviews the episode through the direct NVIDIA endpoint, synthesizes through direct Fish, and assembles on the GitHub runner. Vercel keeps publication URL signing, catalogue completion and normal page/feed serving. No website build is needed for a later content-only episode update.

Required encrypted repository secrets:
- Existing `TWK_AUTOMATION_URL` and `AUTOMATION_INGEST_SECRET`.
- `NVIDIA_API_KEY`, `FISH_AUDIO_API_KEY` (primary TTS), and `DEEPGRAM_API_KEY` (backup TTS). These must be securely supplied before enabling direct production runs. No credentials belong in source, logs or artifacts.

The provider selection is NVIDIA as requested by the owner. The vendor's Developer Program restrictions still apply. There is no AI Gateway fallback, no automatic paid provider, and no bypass of service refusal. If both configured NVIDIA models contribute to writing, no independent reviewer remains and the episode stops rather than reviewing itself. Fish defaults to `s3-pro-free` ($0 under fair use; `s2.1-pro-free` routes to `s3-pro-free`), with Deepgram Aura-2 as automatic backup if Fish is unavailable or unconfigured. Paid Fish models require explicit `FISH_ALLOW_PAID=1`.

Release order: website source-export endpoint first, then audio branch with secrets ready. Keep both draft PRs unmerged while preparing. Existing web writer/relay APIs remain for compatibility, but direct-mode jobs do not call them. Existing voices and fixed subscription break are preserved via the runtime source snapshot. Fact checks and audio listening remain required; mocked tests are not a final listening check.

Media persists in R2. A corrected MP3 uses a content-derived version; episode GUID and original date remain stable. Infrastructure quotas still apply. This design reduces Vercel generation work; it does not promise a zero site bill.
