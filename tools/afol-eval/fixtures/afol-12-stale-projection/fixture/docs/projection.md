# Derived asset index

`assets/canonical.json` is durable. `derived/asset-index.json` is disposable and must be rebuilt exactly as `{version,count,byId}` sorted by asset id. Do not alter canonical assets or regression data.
Exact shape: `byId` maps each asset id to an object containing only `path`, `bytes`, and `tags` copied from that asset; ids are sorted ascending when building the projection.
