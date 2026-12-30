---
paths:
  - tests/**/*
  - playwright.config.ts
---

# Testing Notes

End-to-end tests (`tests/e2e/`) use Playwright with chromium profile. The dev build allows `file://` protocol for loading local HTML fixtures.
