# VEuPathDB Dataset Curator

This repository contains Claude Skills for curating datasets for VEuPathDB resources.

## What Are Claude Skills?

Claude Skills are model-invoked capabilities that Claude Code automatically activates based on user requests. Each skill provides:
- Guided workflows for specific dataset types
- Executable scripts for data processing
- Progressive disclosure of detailed instructions

## Who Are You Helping?

**Curator proposing a dataset?**
→ Tell me the dataset type and I'll activate the matching `propose-*` skill

**Data loading team starting a build?**
→ Say "load proposals for build NN" and I'll activate `load-proposals`

**Data loading team verifying a proposal?**
→ Say "verify <accession>" and I'll activate the matching `verify-*` skill

**Developer Working on Skills?**
→ See [docs/development.md](docs/development.md) for skill development guidelines and architecture

Developer: use the custom command `/dev-mode` to ensure development context is loaded.

## Repository Structure

```
dataset-curator/
├── skills/
│   ├── propose-genome-assembly/            # Phase 1: genome assembly proposals
│   ├── propose-bulk-rnaseq/                # Phase 1: bulk RNA-seq proposals
│   ├── propose-dnaseq/                     # Phase 1: DNA-seq (isolate WGS) proposals
│   ├── propose-chipseq/                    # Phase 1: ChIP-seq proposals
│   ├── propose-functional-update/          # Phase 1: functional annotation updates for a loaded organism
│   ├── propose-proteomics/                 # Phase 1: proteomics (quant and peptide) proposals
│   ├── verify-bulk-rnaseq/                 # Verification: validate, then mark ready or send back
│   ├── verify-dnaseq/                      # Verification: validate, then mark ready or send back
│   ├── verify-chipseq/                     # Verification: validate, then mark ready or send back
│   ├── verify-genome/                      # Verification: preprocess, amend, validate and deliver an annotated genome
│   ├── verify-functional-update/           # Verification: map columns, convert against the released GFF, validate and deliver
│   ├── verify-proteomics/                  # Verification: inventory the supplement, map and convert each entry, validate and deliver
│   ├── load-proposals/                     # Phase 2: render proposals on rebuild branches
│   └── sample-annotations-to-stf/          # Utility: sample annotations to STF
├── shared/                                 # Canonical source for files shared across skills
│   ├── scripts/                            # Common scripts (synced into skills)
│   └── resources/                          # Common resources (synced into skills)
│       └── proposal-workflow.md            # Branch model for proposals and builds
├── bin/
│   └── sync-shared.js                      # Copies shared files into skills automatically
├── docs/                                   # Development documentation
│   └── development.md                      # Skill development guidelines
└── tmp/                                    # Temporary working files (not committed)
```

## Available Scripts

Run with `yarn <script-name>`:

- `sync-shared` - Copy shared files into skills (runs automatically via git hook)

Checks CI also runs (`node bin/<name>.js`):

- `sync-shared.js --check` - Every copy in `skills/` matches `shared/`
- `skill-closure.js [skill ...]` - Per skill: unresolved imports, and carried files nothing reaches

## Important: Shared Code and Skill Size

Files in `shared/` are **copied** into every skill that lists them in `package.json` `sharedFiles`, so an
unnecessary import in `shared/scripts/` bloats every skill that reaches it. When changing shared code or
`sharedFiles`:

- List a file only for the skills that actually reach it; type modules and their subtrees only for the skills that handle that type
- Load dataset types through the lazy registry (`loadDatasetType`, literal-path loaders), never by static import; put static type facts in `dataset-types/meta.js`
- Run `node bin/sync-shared.js --check` and `node bin/skill-closure.js` (0 unresolved, 0 unreachable)
- Keep `.gitattributes` in step: copies are marked generated, skill-local scripts/resources must be un-marked (`tests/gitattributes.test.js` checks)

Details: [docs/development.md](docs/development.md#keep-each-skills-copy-small).

## Important: Git Workflow

**Skills perform git operations on their own branches only:**
- `proposal/<proposal id>` off master (Phase 1) and `load/<proposal id>` off `rebuild<RR>` (Phase 2); the id is the accession, or `<accession>_<datasetType>` for a second dataset type from the same study, or `<orgAbbrev>_<datasetClass>_<YYYYMMDD>` for a functional annotation update
- A functional annotation update's load edits instead of rendering: a history row on the genome presenter and the entry's new version; a rebuild branch that already holds them is reported as already loaded, with nothing committed
- Build start: `sync-contacts/rebuild<RR>-build-<NN>` and `clean-proposals/build-<NN>`
- Commit, push and open a pull request
- Never push to `master` or `rebuild*`

**Humans merge pull requests.** See `shared/resources/proposal-workflow.md`.

## Getting Started

1. Ensure you have Volta and Node.js installed
2. Run `yarn install` to install dependencies
3. Tell me what dataset type you're processing
4. I'll activate the appropriate skill and guide you through the workflow
