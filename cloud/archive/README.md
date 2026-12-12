# PassControl Cloud's archive seal

These files are PassControl Cloud's, published here as public evidence. A self-hosted
instance does not serve them.

- `passcontrol-archive-seal.json`: the root-signed seal over every Ed25519-signed record
  stored on Cloud at its post-quantum cutover. Cloud serves it at
  `https://passcontrol.vertias.eu/.well-known/passcontrol-archive-seal.json`.
- `passcontrol-archive-leaves.csv`: the seal's leaves in order, to recompute its root.

A self-hosted instance that holds its own Ed25519 receipts makes its own seal: see
"Ed25519 cutover" in `docs/self-host.md`.
