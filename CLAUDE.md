# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Figbird is a realtime data management library for React + Feathers applications. It provides React hooks for fetching data that automatically update via realtime events.

## Commands

```bash
npm run tsc       # Type check
npm run lint      # oxlint
npm run ava       # Run tests (AVA)
npm run test      # Full suite: tsc + oxlint + oxfmt + tests with coverage
npm run format    # Format code with oxfmt
npm run build     # Build to dist/
```

Run a single test file:

```bash
npx ava test/figbird-instance.test.ts
```

## Releasing the browser devtools

Run `make release-devtools` from a clean `master` that matches `origin/master` (details in
`extensions/RELEASING.md`). It can wait days for Mozilla approval, so run it in the background and
report what it prints. If it stops, fix what it reports and run it again: it resumes where it left off.

## Changelog

Follow the changelog rules in `AGENTS.md`: short, consumer-facing entries with no implementation detail.
