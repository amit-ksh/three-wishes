# Three Wishes

Say what app you need. An agent builds three that work, each in a microVM of its own. You try them side by side, keep
one, and go on changing it.

The agent runs on a [Fly Sprite](https://fly.io/sprites). The apps run on [virtax](https://virtax.dev), through
[sandbar](https://github.com/amit-ksh/sandbar). Between the two is a Sprites connector, so the key to the machines is
never on the Sprite.

```
 browser ──▶ Sprite: web page + agent ──connector──▶ sandbar ──▶ virtax: one microVM for each app
                         └──▶ the visitor's own AI
```

## What happens to a wish

1. A machine starts from a template in which the app server is already running. Meanwhile the AI plans: a title, the
   starting data, and three different ways to do the job.
2. The data goes into that machine, and the **running machine is forked into three**. Each fork wakes with the server
   and the data in its memory.
3. The AI writes three versions at the same time, one for each fork.
4. The agent **tries each page inside its own machine**: it loads it, runs its scripts and presses its buttons. What
   breaks goes back to the AI, up to twice. A fault that shows only in your browser is reported and mended too, once.
5. You keep one. The other machines are deleted. Yours sleeps when nobody uses it, and wakes when its link is opened.
6. **A change is a fork as well.** Your app is forked with its data, and the change is made in the fork. Undo goes back
   to the machine from before.

## Connect your own AI

Anthropic, OpenAI, Google Gemini, OpenRouter, Fireworks, Nebius, or any other OpenAI-compatible service. The app tries
the key by asking which models it can use, and you choose one.

The key is encrypted and kept in a cookie that page scripts cannot read. The server uses it for your requests and does
not store it. Whoever runs the server could still read it, so use a key with a spending limit.

## Run it on your computer

```bash
pnpm install
pnpm start          # http://127.0.0.1:8080
```

Needs Node 22.16 or later. Without `SANDBAR_URL` there are no machines: the apps run on a stand-in inside the server,
which the page says at the top. `HOST_AI_PROVIDER=claude-cli` in `.env` uses the Claude Code you are signed in to.

## Put it online

1. **A server for the machines.** `bash scripts/check-server.sh` says whether it can run virtax, and changes nothing.
   `bash scripts/server.sh SANDBAR` sets it up. **It takes the server over**, so use one you can throw away.
2. **An HTTPS address for it.** No domain is needed: machines are named in a header, so one ordinary certificate does.
   `scripts/server.sh` ends by telling how.
3. **A Custom API connector on Fly.** Base URL: that address. Token: sandbar's API key, as the header `X-Api-Key`.
   Allow the Sprite `three-wishes`.
4. **The Sprite.** `SANDBAR_URL=<the connector's gateway address> bash scripts/deploy-sprite.sh`

## Safety

- What the AI wrote runs in a microVM without internet access.
- In the browser, a small app has no origin: no cookies, no storage, and no address to talk to but its own data.
- **Anyone with an app's link can use it and see its data**, as with a shared document.
- An address given for a custom AI cannot lead to a private network or to the connector gateway.
- Wishes are limited by visitor, by address and by day.

## Tests

`pnpm test` needs nothing else. `scripts/real.ts` runs the whole app against real virtax machines, with an AI whose
answers are written down; CI makes a cluster for it on every push. `scripts/walk.ts` goes through the app in a browser.

**Not tried yet:** the app on real virtax machines, on a Sprite, and through a connector; and a real key of any provider.
What was tried: the tests, and real wishes made on a developer's computer with Claude Opus 5.6 through Claude Code, on
the stand-in for machines. In the last of them all three versions were ready in 2 min 56 s, and a change took 19 s with
the picture-taking around it.

## What was made when

All of this repository was made in December 2026, during Fly's Hack-mas and the virtax hackathon. sandbar is a project
of its own, made for the latter.
