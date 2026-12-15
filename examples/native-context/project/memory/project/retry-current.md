---
title: Harbor retry jitter seed decision
tags: [harbor, retry, jitter]
supersedes: [retry-obsolete]
---
Seed retry jitter with workspaceId. It stays stable across retries and tab reloads.
Do not use requestId. A retried request receives a new requestId.
