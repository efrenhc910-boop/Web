name: keep-alive
on:
  schedule:
    - cron: '*/9 * * * *'
  workflow_dispatch:
jobs:
  ping:
    runs-on: ubuntu-latest
    steps:
      - run: curl -sS -m 25 https://destroya.fadehost.app/health || true