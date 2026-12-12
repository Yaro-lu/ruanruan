# Ruanruan V1.2.3

[简体中文](README.md) | **English**

**A persistent WeChat character agent built around the official client and independent reply review.**

Ruanruan reads new messages from the official Linux WeChat client and sends replies through its visible interface. She can chat privately or in groups, share media, remember earlier conversations and make plans around her shifts. A separate live API exposes the same persona to a streaming client.

[Models and APIs](#model-integration-and-recommendations) · [Before deployment](#before-you-deploy) · [Deployment sequence](#deployment-sequence) · [AI deployment prompt](#copy-into-codex-or-another-coding-agent) · [Conversation examples](#conversation-examples)

**V1.2.3 · 2026-12-13 · Persona V2.** This release reduces idle memory writes and queue contention, fixes native mentions for punctuation-only names and Moments detection in English and Chinese, and adds optional offline alerts. New installations start with an empty database. [Update notes in Chinese](docs/UPDATES.md) · [Version history](docs/CHANGELOG.en.md) · [Database setup](docs/DATABASE.en.md) · [Deployment](docs/DEPLOYMENT.en.md)

## Model integration and recommendations

### Which model runs where

These are the V1.2.3 role examples and a deployed API configuration. Check model IDs, reasoning settings and the fast tier against your provider. In API mode, M1 and M3 reach the selected provider through the local Codex runner and use that API account. With the Codex backend selected, generation uses the signed-in account. [Role configuration](character-models.example.json)

| Stage | Reference model and settings | When and how it runs |
| --- | --- | --- |
| M0 participation | `gpt-5.6-luna` · `none` · `default` | Direct Responses request when participation needs a decision. Eligible private messages, native mentions and quotes go straight to generation. |
| M1 dialogue | `gpt-6-luna` · `none` · `fast` | Codex app-server resumes the character thread, generates the reply and can look up memories or media. |
| M2 factual review and re-review | `gpt-6-luna` · `none` · `fast` | Independent `/responses` request in API mode. Simple greetings can pass local checks. A revised draft is reviewed again. |
| M3 revision | `gpt-6-luna` · `none` · `fast` | A separate runner session revises once when the first review identifies a specific issue. |
| Life decisions, memory extraction and summaries | `gpt-6-luna` · `low` · `default` | Life decisions use the heartbeat backend. Background consolidation can use the selected API with `scope: character`. Local ticks and lexical searches run without a language model. |
| Visual recovery and isolated code repair | `gpt-6.1-sol` · `high` · `default` | Configured separately. Visual recovery handles eligible GUI faults. Code repair runs in a separate Codex CLI job. Ordinary OCR uses local RapidOCR and ONNX Runtime. |
| Optional live chat | The OpenAI example uses `gpt-6-luna` with `low` or `none` | Separate `POST /v1/chat` endpoint. Review starts off. When enabled, the OpenAI configuration defaults to `gpt-6-sol` / `medium` for review. |

### External services and credentials

Text chat requires a working generation backend. To reproduce the full API configuration above, also configure an API provider for M0. Set up the optional services according to the features you need.

| Service | When it makes a request | What to prepare |
| --- | --- | --- |
| Codex backend or OpenAI-compatible model provider | Generation, review, revision and selected background tasks | A Codex login for the service user, or a base URL, API key and model access. The main chat API needs Responses, streaming and tool calls. Select it in `llm.json` and set `useRoleModels: true` to use the role-specific IDs. |
| Semantic embedding API | Background indexing and eligible semantic lookups | Optional `/embeddings`. The reference profile is `text-embedding-3-small`, 1,536 dimensions, in `providers/openai-embeddings.json`. Local facts and full-text search also work on their own. |
| Speech transcription | An audio message has no usable WeChat transcript | Optional `/audio/transcriptions`. Select the provider and its actual model in `providers/asr.json`. One deployed configuration uses `gpt-transcribe`. |
| Image generation | A selected image plan proceeds after foreground delivery | Optional `/images/edits`, an accessible image model and your own character reference art. One deployed configuration uses `gpt-image-2.5-flare`. Existing local media can be shared independently. |
| MemeCub | Search and download an external sticker | Optional MemeCub key in `providers/memecub.json`. Local stickers use a separate media directory. |
| Open-Meteo | Background character weather and optional fishing location/forecast lookups | The client uses the keyless weather endpoint. Supply the character's city and optional coordinates. Chat reads the local weather cache. |

SQLite, FTS5, sqlite-vec and desktop OCR run locally. A Windows streaming client supplies its own comment collector, speech synthesis and avatar. It calls the Linux dialogue API for text.

### Recommendations for Chinese character dialogue

**For Chinese conversations, try DeepSeek V4.1 Flash or Gemini 3.8 Flash first.** In the author's experience with this project, these models more readily produce natural Chinese phrasing, character voice and group-chat responses. This recommendation reflects the current persona prompts and conversational setting; results depend on configuration, model version and provider.

Use the model ID shown by your provider or gateway. Verify Responses streaming and tool calls before switching the main dialogue.

## Quick start and deployment

For a fresh install on x86_64 Linux, clone the repository as the user that will run the bridge and run `node scripts/setup-linux.mjs`. The wizard checks dependencies, selects Codex by default, and lets you resume after the WeChat QR sign-in by running the same command again. Use its `model` and `status` subcommands after installation. [Linux setup wizard](docs/DEPLOYMENT.en.md#first-installation-wizard)

### Before you deploy

| Item | What to prepare | How to check |
| --- | --- | --- |
| Host and access | The reference platform is x86_64 Linux with system and user systemd services. Choose a permanent service user with Docker access and privileges to install the project’s system units and network rules. | `uname -m`, `systemctl --user status`, `docker info` |
| Runtime | Node.js ≥ 22.13.0, npm, Python ≥ 3.11, Git, Docker Engine and Compose plugin, and a compatible Codex CLI/app-server on the service user’s path. | `node -v`, `python3 --version`, `docker compose version`, `codex app-server --help` |
| Network and desktop | Provide SSH or trusted HTTPS access, a desktop password, `ip`, `iptables` and `flock`. Choose a free private IPv4 subnet. The host needs access to source, npm packages, container registries and your model endpoint. | Inspect `ip -4 route`, existing Docker networks and listening ports. Put `WCB_WECHAT_SUBNET` in `/etc/ruanruan/desktop-network.env`. |
| Storage and memory | Choose a checkout, a private runtime directory and a backup destination. The desktop template has a 1,200 MiB memory limit. The reader, OCR, Node, builds and OS need additional capacity. | Check `free -h` and `df -h` before pulling images. |
| WeChat and model accounts | Have an authorized WeChat account, its signed-in phone and an identifiable administrator contact. Choose a model backend and obtain its login or provider key. | Complete QR login and phone confirmation in person. Store API keys locally in files with mode `0600`. |
| Optional inputs | Bring your media library, character reference images for generation, and any desired embedding, ASR, MemeCub or live client credentials. | Verify text chat first, then enable the features you need. [Deployment guide](docs/DEPLOYMENT.en.md) |

### Deployment sequence

1. **Clone and build** as the service user. Installation builds `dist/`, and the desktop build creates `dist-desktop/`.

   ```bash
   git clone https://github.com/Yaro-lu/ruanruan.git ruanruan
   cd ruanruan
   npm ci
   npm run build:desktop
   ```

2. **Create private application data.** For a fresh install, copy `desktop/bridge.example.json` and `character-models.example.json`, link persona V2, set host paths and configure credentials. Keep `enabled: false`. For an upgrade, back up and preserve identities, cursors and receipts.
3. **Check offline, then start the desktop.** Run the guide’s selected tests with temporary data, configure the subnet and service paths, install manual takeover, and start direct networking before the GUI. Open the desktop over SSH forwarding or trusted HTTPS.
4. **Log in and verify the identities.** The account holder scans and confirms on the phone. Verify the character account and administrator contact. Install the reader and run `python3 desktop/database_operator.py --prepare` while transport is disabled. Check the binding and initial intake position.
5. **Activate and accept.** Use the complete `node desktop/activate.mjs --transport database` invocation in the guide. From your own account, send a normal message and verify the reply, its server receipt and takeover release. Build the separate `/v1/chat` service if you need live chat. [Step-by-step commands and upgrades](docs/DEPLOYMENT.en.md) · [Live protocol](docs/LIVE-API.md)

### Copy into Codex or another coding agent

```text
Deploy V1.2.3 of https://github.com/Yaro-lu/ruanruan on this Linux host. Read README.en.md, AGENTS.md, desktop/AGENTS.md and docs/DEPLOYMENT.en.md first. Verify the checkout version and service user.
1. Detect an existing installation and inspect runtimes, disk, memory, ports and Docker networks. Initialize fresh private data for a new install, or back up an existing one. Scope changes to this project.
2. List the WeChat login, owner binding, model endpoint and optional services I need. Give me the local credential filenames and permissions so I can enter secrets on the host. Configure M0–M3 from the role example and report the effective provider, model, effort and transport.
3. Install dependencies, build the desktop and run offline checks against temporary data. Configure persona V2, data paths, subnet, systemd and manual takeover. Start the login desktop and give me the local access URL.
4. Wait for me to scan the QR code, approve on my phone and verify identities. Run --prepare with transport disabled. Verify the binding and intake position before activation. Use a normal message I initiate to verify intake, the reply and the server receipt. Enable optional capabilities as requested.
5. Report the actual access URL, data and backup locations, service and log commands, offline results, service health, real delivery status and any remaining human steps.
```

## Core features

- **Official-client transport:** Read-only incremental database intake and GUI sending, without Hook injection or an unofficial message-sending protocol. New outgoing records confirm delivery.
- **Layered persona and life:** Separate fixed character definition, shared energy/mood/finances, per-person relationships and public group context, reducing state overwrites and private-context leakage.
- **Generation, review and revision:** M1 generation and independent M2 review, followed by M3 revision and re-review when needed. Dialogue and internal state are checked separately to reduce confusion between intended and completed actions.
- **Lightweight persistent memory:** SQLite, FTS5 and sqlite-vec provide hybrid retrieval, evidence-linked corrections and forgetting tombstones while distinguishing facts, plans, reports and uncertainty.
- **Multimodal interaction and private media:** Existing photos, videos and cartoon reactions first; existing voice transcripts or optional ASR; delivery history to reduce repeats, plus optional asynchronous image generation.
- **Takeover and recovery:** Browser interaction holds the shared UI lock. Durable queues, receipts, supervision and backups support recovery; uncertain sends retain evidence for inspection.

> **Operating boundary:** Automating the real client still carries WeChat account-restriction risk. This project is for engineering research; use a test account and comply with applicable platform terms.

- **Sleep and life rhythm:** Checks every 15 minutes while awake and two hours while asleep; group intake pauses during sleep, and private chat uses a multiple-message wake threshold.
- **Separate live interface:** POST /v1/chat reuses the persona with viewer identity, idle speech and playback feedback; live memories remain separate from private WeChat context.

Location-sensitive heartbeat threads can continue when the character arrives at the right place. Without new progress, a thread waits for its next eligible opportunity.

## Conversation examples

### A chat during a shift

A question about work leads from stocking shelves to cooking noodles on a day off.

![A chat during a shift](docs/images/wechat-store-chat.png)

### Making plans for West Lake

An earlier idea becomes a plan for Friday afternoon. The two have yet to pick a meeting place.

![Making plans for West Lake](docs/images/wechat-west-lake-plan.png)

### A familiar exchange

An emoji opens the conversation. When the other person says they miss her, Ruanruan answers in kind.

![A familiar exchange](docs/images/wechat-familiar-chat.png)

## Technical design

### Abstract

The engineering problem is maintaining identity, facts, relationships and behavior across repeated conversations, group interactions, media sharing and process restarts. The system separates fixed persona prompts, local dynamic state, evidence-linked memory, independent review and confirmed delivery. Models propose interpretations and responses; local code enforces identity, visibility, state constraints, asset availability and delivery evidence. This document describes implemented mechanisms and design tradeoffs, without presenting operational experience as controlled experiments or claiming unmeasured quality or latency improvements.

### 1. Design goals and state layers

A convincing character needs more than a writing style. She must remember who said what, distinguish plans from completed actions, avoid describing an old photo as newly taken, and avoid restoring intimacy merely because someone apologized. These concerns belong to separate state layers.

| Layer | Stored information | Use |
| --- | --- | --- |
| Fixed persona | Identity, background, expression, values, interests and boundaries | Generation instructions; not rewritten arbitrarily each turn |
| Shared life | Mood, energy, finances, weekly roster, activities and plans | Local time/rule settlement with model-proposed life decisions |
| Per-person relationships | Accumulated affection, closeness, conflict residue and interaction stance | Changes grounded in that person's actual interactions, separately from global mood |
| Conversation knowledge | Facts, plans, reports, uncertainty, sources and validity times | Read/write and recall constrained by identity and private/group scope |
| Delivery state | Candidates, review, queues, leases and confirmed outgoing records | Establishes what was actually said or sent, separately from model intent |

The character shares her own life state across conversations. Private information remains scoped: public group context belongs to the real group ID, and relationship continuity does not authorize private-chat disclosure into a group.

### 2. From an incoming message to a reply

Purple nodes involve remote model requests; blue nodes run locally. **The local app-server orchestrates work; model inference may still be remote. Local OCR is not a remote model call.**

```mermaid
flowchart TD
    IN["Official WeChat receives message"] --> READ["Read-only incremental intake: identities, source IDs and durable cursors"]
    READ --> GATE{"Private/group participation conditions"}
    GATE -->|Participating| BATCH["Ambient group batches: 15 seconds; direct interaction: two-second quiet window"]
    GATE -->|Not participating| ROOM["Save public group context; periodically check new records"]
    ROOM -.-> GATE
    BATCH --> DIRECT{"Host-confirmed private chat, native mention or quote?"}
    DIRECT -->|Yes| CONTEXT["Current identity, context, memory, life and media"]
    DIRECT -->|No| M0["Remote M0: API participation decision"]
    M0 -->|Reply| CONTEXT
    M0 -->|Quiet| QUIET
    M0 -->|Failed| RETAIN
    CONTEXT --> M1["Remote M1: character generation"]
    M1 --> SPEAK{"Text or an action to deliver?"}
    SPEAK -->|No: local quiet validation| QUIET
    SPEAK -->|Yes| FRESH{"New unincorporated input from the same person?"}
    FRESH -->|Yes| BATCH
    FRESH -->|No| SIMPLE{"Simple social exchange without updates or actions?"}
    SIMPLE -->|Yes| DECIDE
    SIMPLE -->|No| M2["Remote M2: dedicated API fact review"]
    M2 --> REVIEW{"Review outcome"}
    REVIEW -->|Needs revision| M3["Remote M3: revision"]
    M3 --> M2B["Remote M2: re-review"]
    M2B --> CHECK{"Approved?"}
    CHECK -->|No| RETAIN["Retain failed task without delivering candidate"]
    CHECK -->|Yes| DECIDE
    REVIEW -->|Approved| DECIDE{"Still current and chooses to speak?"}
    REVIEW -->|Request failed| RETAIN
    DECIDE -->|No| QUIET["Remain quiet or continue new input"]
    DECIDE -->|Yes| OUT["Durable outgoing queue and send lease"]
    OUT --> UI["UI lock, safety/target checks, native mention, paste and local OCR"]
    UI --> SEND["Send once through the client"]
    SEND --> RECEIPT{"New outgoing record matches target, text/media, mentions and server ID?"}
    RECEIPT -->|Yes| DONE["Persist sent receipt and actual delivery"]
    RECEIPT -->|Verified image, no exact receipt| PEND["Keep this image pending, continue the queue"]
    RECEIPT -->|Other uncertain delivery| HOLD["Hold for inspection"]
    classDef remote fill:#f3e8ff,stroke:#7e22ce,color:#3b0764,stroke-width:2px;
    classDef local fill:#eff6ff,stroke:#2563eb,color:#172554;
    classDef held fill:#fff7ed,stroke:#c2410c,color:#7c2d12;
    class M0,M1,M2,M3,M2B remote;
    class IN,READ,GATE,BATCH,DIRECT,ROOM,CONTEXT,SPEAK,FRESH,SIMPLE,REVIEW,CHECK,DECIDE,QUIET,OUT,UI,SEND,RECEIPT,DONE local;
    class RETAIN,HOLD held;
```

Explicit interactions may bypass M0; ambient group chat retains its participation decision. M1 quiet decisions finish locally. Limited simple social exchanges can bypass M2; other text receives fact review. Revision adds M3 and re-review. Tool, media and background branches make the request count variable.

| Stage | Remote model? | Trigger |
| --- | --- | --- |
| Intake, identity, queues, batching, UI and OCR | No | Normal local processing |
| M1 / M2 / M3 | Yes | Generation and review; revision when required |
| Speech | Optional | Prefer WeChat's existing transcript; otherwise decode real audio and use configured ASR |
| Image understanding | Within M1 / M2 | Attach images when semantic understanding is needed; no mandatory separate vision call |
| Text embeddings | Optional | Useful semantic recall with a query-cache miss; background indexing of new text |
| Consolidation and life decisions | Conditional background calls | New records, idle time, interval and quota requirements |
| Image generation, visual recovery and isolated code repair | Optional, configured calls | Eligible plans or faults; not a fixed cost per turn |

See [ARCHITECTURE.en.md](docs/ARCHITECTURE.en.md) for the complete flow, background branches, budgets and source entry points.

### 3. Lessons from iterative persona design

The current persona does not rely on a long list of personality adjectives. It defines the evidence behind a reaction and stores persistent information in code. The following tradeoffs correspond to the current [GENERATE.md](personas/ruanruan/GENERATE.md) and [REVIEW.md](personas/ruanruan/REVIEW.md), rather than a historical changelog.

#### 3.1 From answering tasks to reacting as a character

A prompt focused only on helping tends to produce a polite service agent: answering every message, summarizing, asking follow-ups and accepting formal work. The current prompt considers activity, energy, interests and relationships before deciding whether and how much to speak. Short messages and multiple bubbles are output conventions; the underlying constraint is a reaction grounded in the current situation. Group activity windows and standby observation are maintained locally. An `@` in an email address or emoticon is not a native WeChat mention.

#### 3.2 From mood labels to layered relationships

A bad mood cannot explain every relationship change. Shared mood describes the day; affection and closeness accumulate toward a person; conflict residue tracks unresolved interactions. A brief irritation does not automatically erase a lasting relationship, and repeated apologies do not provide free affection. Willingness to repair, an attempted repair and a completed repair are distinct; completion needs evidence in the actual reply.

#### 3.3 From prohibition lists to grounded boundaries

A temporary refusal does not automatically create a permanent taboo. Ordinary selfies, reactions and short videos have no rigid high-affection gate. The model decides willingness in context, while code checks asset existence, source and sending history. This preserves natural choice without maintaining the persona through invented claims such as having just taken a photo.

#### 3.4 From narration to verifiable actions

Wanting, planning and completing are separate meanings. Schedules, balances and energy are settled by the state machine; proposing a plan does not execute it. Retrieving an asset does not select it, and selecting it does not deliver it. An actual red-packet message can justify acknowledging the gesture, but not inventing a received amount or changing real funds.

#### 3.5 Generation and review have different responsibilities

Generation owns emotions, relationship attitudes, wording and the decision to speak. Review checks explicit factual contradictions, record attribution and actual actions. Missing records, ordinary memory mistakes and casual relationship labels do not trigger a rewrite. A rejection must cite the candidate text and a conflicting fact available in the current turn. Invalid bookkeeping corrections are discarded without suppressing valid speech; destination and execution checks remain in place. Memory supplies helpful context rather than permission to speak.

| Failure pattern | Current mechanism |
| --- | --- |
| Repeated introductions or lost dynamic state | Separate persona files from life/relationship storage; continue the same person's/group's session |
| Private information appearing in groups | Real identities, scope enforcement and source/visibility review |
| Treating an intended action as completed | Separate plans, candidates, review and actual receipts |
| Stiff wording or unjustified refusal after review | Change grounded errors while preserving valid voice and willingness |
| One interaction resetting mood and intimacy | Evolve shared mood, lasting relationships and short-term conflict separately |

These checks validate structure and evidence, not the naturalness of every exchange. Character quality still needs realistic multi-turn replay covering false memories, unnecessary refusals, excessive enthusiasm and consistency.

### 4. Memory: authoritative records, retrieval indexes and long-term evolution

#### 4.1 Multiple records rather than an ever-growing summary

The message journal stores events; evidence-linked notes store preferences and observations; an atomic fact store keeps correctable structured knowledge; short-term continuity tracks unfinished topics. Relationships and the character's own life are maintained separately. Vectors help locate records and are not the sole authority for facts.

`memory-facts.sqlite3` uses SQLite WAL. Facts include subject, attribute, scope, assertion type, validity time and recording time. `fact_sources` preserves message IDs, speakers and quotations. Plans, reported information and uncertainty remain distinct from confirmed facts. Replacing a value requires an explicit `supersedes` relationship within the same subject, attribute, assertion and scope, preventing late old evidence from overwriting newer knowledge.

Default turn context includes at most 8 facts and 5 notes, with approximately 7,500 bytes budgeted for notes JSON. `memory_recall` retrieves more when needed. Recent history, life state, relationships and retrieved records still consume model input tokens.

#### 4.2 Vector-store architecture

Each visibility scope has its own `semantic-<scope hash>.sqlite3`, using SQLite, FTS5 and `sqlite-vec` without a separate always-running vector database service.

```mermaid
flowchart LR
    J["Source message journal"] --> DOC["Scope-specific documents: text, hash, kind and expiry"]
    N["Evidence-linked notes and fact material"] --> DOC
    DOC --> FTS["FTS5 lexical index"]
    DOC --> E["Remote background embedding"]
    E --> V["vec0 cosine tables by encoder profile"]
    Q["Current query"] --> FTS
    Q --> CACHE{"Profile + query-text cache"}
    CACHE -->|Miss and worthwhile| QE["Remote query embedding"]
    CACHE -->|Hit| V
    QE --> V
    FTS --> R["Local ranking and reciprocal rank fusion"]
    V --> R
    R --> SRC["Small relevant selection with original sources"]
    classDef remote fill:#f3e8ff,stroke:#7e22ce,color:#3b0764,stroke-width:2px;
    class E,QE remote;
```

| Structure | Responsibility |
| --- | --- |
| `documents` | Document IDs, content hashes, text/JSON, kind, expiry, chat flags and lexical tokens |
| FTS5 and triggers | Lexical index synchronized with documents |
| `vectors` / `vectors_<profileHash>` | Separate `vec0` cosine vectors for the compatible default and other encoder profiles |
| `embedding_profiles` | Model, endpoint, revision, dimensions and text-processing recipe |
| `meta` | Source cursors, revisions and incremental progress |
| `query_cache` | Query vectors isolated by profile/text, valid for 24 hours |
| `usage` / `usage_details` | Embedding usage and raw provider usage data |

The encoder fingerprint includes provider, base URL, model, revision, dimensions, prefix, normalization, preprocessing and chunk version. **Equal dimensions, or even the same model name, do not establish the same vector space.** Different profiles are not mixed. The default embedding configuration is `text-embedding-3-small` with 1,536 dimensions; deployments must check their actual configuration and provider support.

#### 4.3 Hybrid recall and fallback

Scope restrictions apply before two candidate paths:

1. FTS5 `bm25` retrieves up to 128 lexical candidates, supplemented with character observations when appropriate. Local `rankMemories` uses BM25, Chinese lexical anchors and observation weighting to select 16.
2. Cosine vector search returns 16 candidates.
3. The paths are fused with `Σ 1 / (30 + rankIndex)`, where `rankIndex` starts at zero, returning 5 records. **There is no additional LLM reranking request.**

Brief greetings can use local recall. For a substantive turn with an available index, the query embedding can run alongside local recall. If it times out, generation can use the local candidates.

#### 4.4 Incremental indexing, consolidation and forgetting

Messages are chunked in order, with at most 6 per chunk and boundaries around 30-minute gaps or 3,500 characters. Ordinary appends recompute the tail chunk and small notes. Source revisions and forgetting trigger the corresponding rebuild. Background embedding runs for new content during idle checks; writes revalidate document ID, hash and row identity so late responses cannot restore deleted or corrected material.

Consolidation requires new records and 45 seconds of idle time, with at least five minutes between attempts. Results must link to real sources; model guesses cannot become user facts. Relationship updates have one live, reviewed delivery writer, so background consolidation does not add affection again.

Forgetting uses tombstones to prevent replay from recreating the same fact, removes related vectors and masks forgotten passages during recall. It stops use of that memory; **it does not physically erase the original WeChat database, every journal or existing backups**. Source-data deletion requires a separately defined cleanup scope.

Facts track validity, importance and strength separately. Independent evidence from actual conversations can reinforce a memory. Events keep the same ID across rescheduling and cancellation. A cross-event summary cites its source events and expires when their versions change. Recall rechecks sources before injecting a bounded selection into the current thread. [Database and lifecycle](docs/DATABASE.en.md)

Source: [memory-fact-store.ts](src/memory-fact-store.ts), [memory-context.ts](src/memory-context.ts), [semantic-memory.ts](src/semantic-memory.ts), [memory-recall.ts](src/memory-recall.ts), [consolidation.ts](src/consolidation.ts).

### 5. Images and videos: archival, selection and delivery

#### 5.1 Catalog structure and provenance

Deployers supply the private library. The original and generated-asset catalog JSON files are merged. Entries contain a stable `asset_id`, type, file, title, description, tags, suggested uses, character ID and SHA256, with optional video source, watermark/end-card and scene-reference metadata. `realpath` validation restricts files to the configured image, video and cartoon-character directories.

Provenance distinguishes supplied character media, generated scenes and reaction services. Library membership does not establish today's outfit, current location or a newly taken photo. Extracted video frames are marked `video_frame`; cartoon reactions express feelings rather than proving an action occurred. `refresh-local-media` maintains conventionally named cartoon expressions/actions and scene references while preserving other manually maintained entries. It does not automatically understand an arbitrary media folder.

#### 5.2 Selecting relevant media

Current media search uses **catalog text and tag matching**, without a media semantic vector index. It filters by type, reaction purpose or scene reference, then scores titles, descriptions and tags. Explicit topics favor relevant matches; random selection still respects the topic filter.

Candidates diversify clips from the same source video and deprioritize the last three same-source sends. Broad queries can mix images and videos, with at most five candidates offered to the model. Each conversation keeps its own sending history: normally unseen assets are preferred, then cycling when all have been used, or an explicit repeat when requested. The character chooses whether to share; code checks validity and delivery.

Incoming images first use exact SHA256 matching, then a 256-bit dHash from a 17×16 thumbnail, color difference and candidate separation against the known album. Screenshots may have their main image region extracted. Fingerprints are cached by size, mtime and directory state. This matches approximately whole known images; it is not face recognition and does not guarantee identification from arbitrary crops or new photos.

#### 5.3 Candidates, reservations and receipts

```mermaid
flowchart LR
    CAT["Private catalog"] --> FIND["Text/tag search and delivery-history ranking"]
    FIND --> PICK["Character selects an asset ID"]
    PICK --> REVIEW["Independent review"]
    REVIEW --> RES["SQLite transaction reserves asset/hash"]
    RES --> SEND["GUI sends image or video"]
    SEND --> RECEIPT{"Real media receipt"}
    RECEIPT -->|Confirmed| LEDGER["Commit sends ledger and link source message"]
    RECEIPT -->|Unknown| WAIT["Retain uncertainty and avoid resending"]
    classDef remote fill:#f3e8ff,stroke:#7e22ce,color:#3b0764,stroke-width:2px;
    class PICK,REVIEW remote;
```

In `media-state/<conversation hash>.sqlite3`, `reservations` tracks the job, asset and content hash; `sends` also records source group and send time. Transactions reduce concurrent duplicates; only a real media receipt confirms delivery. A failed caption does not undo an already-sent image, and uncertain delivery is not released for blind retry. Resetting character memory does not reset media sending history.

#### 5.4 Optional image generation

When no suitable asset exists and configuration allows it, the character may choose an image-generation plan. It must pass review, and its foreground reply must be delivered before the plan is queued. Jobs are persistent and count against daily quota when queued; interrupted requests are marked failed rather than automatically paying for another generation after restart.

Generation uses character references and optional scene references. Images, SHA256, model and timestamp enter the generated catalog, then use normal delivery when appropriate. There is no video generation, comprehensive video-audio understanding or extra M2 visual review of generated output. File-format validation does not prove visual quality or identity consistency.

Source: [media-catalog.ts](src/media-catalog.ts), [media-recognition.ts](src/media-recognition.ts), [media-state.ts](src/media-state.ts), [character-media.ts](src/character-media.ts), [generated-images.ts](src/generated-images.ts).

### 6. Latency and resource optimization

End-to-end latency consists of `intake/batching + context preparation + generation/tool round trips + review/revision + UI queueing + sending/receipt`. One API duration does not represent what the user experiences, and background CPU/memory contention can worsen tail latency.

#### 6.1 Implemented measures

| Measure | Effect and tradeoff |
| --- | --- |
| Incremental database intake and durable cursors | Avoid screenshot-based inbox scanning and resume after restart |
| Same-speaker two-second quiet window | Combine consecutive input and reduce stale/repeated generations, with a short added wait |
| New-input checks | Reject stale candidates after generation and initial review |
| Session reuse per person/group | Reduce repeated initialization and preserve continuity; history still costs input tokens |
| Separate role models | Current M1/M2/M3 example: gpt-6-luna / none / fast; M0 and background roles are configured separately |
| Memory budgets, caching and fallback | Small fact/note selections, query-vector cache, short timeout and lexical fallback; no model reranker |
| Existing local media first | Local search, matching and ledgers; existing assets can avoid image generation |
| Asynchronous consolidation, indexing, life and generation | Move eligible work off the foreground path using new-content and idle conditions |
| Ordinary text delivery | Focus the editor and paste in one desktop-control call. The target, draft and server receipt are still checked. |
| Local OCR and bounded recovery | Routine GUI checks stay local; visual models run only for eligible faults |
| OCR crops and caches | Changed-region recognition for native mentions, narrow title/send-button regions, pixel/dimension/base-frame caches and reusable idle safety checks |

Fast is a configurable service tier; its latency benefit depends on the endpoint and load. Temporary measurements are not published as product guarantees.

#### 6.2 Proposed next steps, not yet implemented

1. **Measure per-stage p50/p95 first.** Track queueing, generation, tools, review, UI and receipts separately for text, images, speech and revision.
2. **Evaluate batching windows by scenario.** Retain batching for consecutive messages and test shorter waits for complete short input, measuring stale replies as well as speed.
3. **Measure existing OCR optimizations.** Compare cache hits, local crops, full safety checks and cold starts before removing more work; retain final identity, mention and receipt checks.
4. **Compare memory latency by stage.** Use the local, embedding and vector-search timings already recorded to identify what contributes to slow turns.
5. **Tune context under quality constraints.** Replay history to measure recall and false memories before changing chunks, candidate counts or prompts. Keep review and identity checks.

These are proposals for validation, not completed features. Reducing repeated requests and wasted work takes priority over more quota or hardware.

### 7. Recovery, takeover and operating boundaries

Systemd restarts workers and the durable queues resume. If an image was clicked, the target still matches, the editor cleared and the database returned no matching receipt, that image stays pending while later messages can proceed. The worker can reconcile a late receipt read-only for ten minutes. Other uncertain deliveries retain the send hold. A configured login recovery can try the remembered account and request human confirmation when required.

Interactive browser access holds the shared UI lock and blocks concurrent automated UI operations. Disconnecting releases the lock but does not clear an existing safety hold or uncertain send. Read-only intake, visible-client sending and local OCR are implementation choices, not guarantees against platform account restrictions.

Backups use SQLite's backup API and manifest validation. Each database snapshot is consistent, but the set is not one global transaction. Restore drills use a new directory rather than overwriting online data. Isolated repair requires validation, baseline checks and idle deployment conditions; unchanged source is not a deployed fix.

Voice transcripts may be wrong. Prefer existing transcripts, otherwise use cached ASR from real audio. Ambiguous names, amounts, negation or important actions should be confirmed briefly rather than treated as certain facts.

### 8. Validation and reproduction

Offline tests cover routing, batching, review, fact scopes, encoder profiles, media receipts, manual takeover, recovery and backups with mocks and temporary files/databases. The deployment guide lists a first-install subset; `npm test` runs TypeScript tests and Python desktop tests live in `tests/`. Real WeChat behavior, speech, image quality and conversational naturalness still require acceptance in the target environment.

Evaluate persona consistency, evidence behind facts, privacy scope, media relevance and actual delivery, duplicates, reply p50/p95 and usage by model stage separately. Missing usage remains unknown; costs are not inferred without prices.

| Purpose | Reference |
| --- | --- |
| Deployment and AI-assisted setup | [docs/DEPLOYMENT.en.md](docs/DEPLOYMENT.en.md) |
| Complete flow and model-call locations | [docs/ARCHITECTURE.en.md](docs/ARCHITECTURE.en.md) |
| Desktop operation, takeover and diagnosis | [desktop/README.md](desktop/README.md), Chinese |
| Persona and independent review | [GENERATE.md](personas/ruanruan/GENERATE.md), [REVIEW.md](personas/ruanruan/REVIEW.md) |
| Role models and backend examples | [character-models.example.json](character-models.example.json), [llm.example.json](llm.example.json) |
| Facts and vector memory | [memory-fact-store.ts](src/memory-fact-store.ts), [semantic-memory.ts](src/semantic-memory.ts) |
| Media and sending history | [media-catalog.ts](src/media-catalog.ts), [media-state.ts](src/media-state.ts) |

## Credits and license

Evolved from [DrDavidDa/WeChatCodex](https://github.com/DrDavidDa/WeChatCodex), retaining its author attribution and [MIT License](LICENSE). The reader integration uses [ChisBread/wechat-ai](https://github.com/ChisBread/wechat-ai); see [UPSTREAM.txt](desktop/db-worker/UPSTREAM.txt). Optional fishing knowledge retains its [source and license](third_party/bigfish/SOURCE.md). Deployers provide appropriately licensed character assets and model services; the source-code license does not grant rights to private media or third-party services.

## Roadmap

The supported deployment uses Linux. A Windows GUI integrating the WeChat view, memory store, interchangeable model providers and one live API address is in the backlog. [Windows roadmap](docs/ROADMAP.en.md)
