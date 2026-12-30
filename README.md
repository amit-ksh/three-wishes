# Three Wishes

A workspace where every task gets an agent with a computer of its own. Ask it to build an app, research a question, test
a website, work through a spreadsheet, fix code or write a document. It works in a Linux machine with a shell, files, a
browser and the internet, and shows you the result beside the conversation.

[![Watch the demo: three agents build the same app in three ways](docs/video.jpg)](https://youtu.be/Wlcjf41HYEM)

**[Watch the demo](https://youtu.be/Wlcjf41HYEM)** (2½ minutes) · **[See it live](https://three-wishes-b7zk.sprites.app)** (to start a task you need an access code) · **[Run it yourself](SELF-HOSTING.md)**

## Built with

<table><tr>
<td align="center"><a href="https://fly.io/sprites"><img src="public/logos/fly.svg" width="36" height="36" alt=""><br>Fly Sprites</a></td>
<td align="center"><a href="https://virtax.dev"><img src="public/logos/virtax.png" width="36" height="36" alt=""><br>virtax</a></td>
<td align="center"><a href="https://developer.box.com"><img src="public/logos/box.svg" width="36" height="36" alt=""><br>Box</a></td>
<td align="center"><a href="https://deepgram.com"><img src="public/logos/deepgram.svg" width="36" height="36" alt=""><br>Deepgram</a></td>
<td align="center"><a href="https://www.pinecone.io"><img src="public/logos/pinecone.png" width="36" height="36" alt=""><br>Pinecone</a></td>
<td align="center"><a href="https://workos.com"><img src="public/logos/workos.png" width="36" height="36" alt=""><br>WorkOS</a></td>
<td align="center"><a href="https://fireworks.ai"><img src="public/logos/fireworks.svg" width="36" height="36" alt=""><br>Fireworks</a></td>
<td align="center"><a href="https://nodejs.org"><img src="public/logos/node.svg" width="36" height="36" alt=""><br>Node.js</a></td>
<td align="center"><a href="https://www.typescriptlang.org"><img src="public/logos/typescript.svg" width="36" height="36" alt=""><br>TypeScript</a></td>
</tr></table>

**Try 3 ways** forks the running machine into three. An agent goes about the task in another way in each, and you keep
the best. Every message can be gone back from, with the machine as it was then.

The agent runs on a [Fly Sprite](https://fly.io/sprites). Its machines run on [virtax](https://virtax.dev), through
[sandbar](https://github.com/amit-ksh/sandbar). Between the two is a Sprites connector, so the key to the machines is
never on the Sprite.

```
 browser ──▶ Sprite: web page + agent ──connector──▶ sandbar ──▶ virtax: one microVM for each task
                         └──▶ the visitor's own AI
```

## How it works

- **The agent has five tools:** run a command, read, write and edit a file, and show something. There are more for the
  services below, and with Claude it searches the web. It works until the task is done, and you can stop it at any time.
- **What it shows** is a file, a folder, or a server that runs in the machine, live, at a link of its own.
- **A fork takes the memory along.** Three agents go on from the same running programs, not from a copy of the files.
- **Going back is a fork too.** Before each message the machine is forked, and the fork sleeps. Up to four are kept.
- **Idle machines sleep** after ten minutes, and wake when somebody opens what they show.

## Files, speech, memory and sign-in

Each of these is there when it is set up (`.env.example` has the names), and the workspace does without it when not.

- **[Box](https://developer.box.com): your own files.** Visitors connect their own Box and pick files in a list. The
  agent gets copies of those, and saves into one folder of its own, "Three Wishes". It cannot look at anything else, so
  a page or file that tries to lead it astray gets no further either. The sign-in is kept encrypted on the server, and
  no agent or machine gets it.
- **[Deepgram](https://deepgram.com): speech.** Speak a task in place of typing it. An agent can also turn a recording
  into text, with the speakers told apart.
- **[Pinecone](https://pinecone.io): memory.** Earlier tasks are found by what they were about, by you in the list and
  by the agent, which can go on from their files. Each task that is found is checked to be yours. What you asked for and
  the agent's last answer are stored there, up to 1,800 characters, until the task is deleted.
- **[WorkOS](https://workos.com): sign-in,** after the access code, by a code in a mail that is typed in on the same page.
  Your tasks are there on your other devices then.

On a Sprite, connectors add the keys of Deepgram, Pinecone and WorkOS. Box's connector belongs to one account, and here
everybody connects their own, so the secret of the Box app is in the Sprite's settings.

## Connect your own AI

Anthropic, OpenAI, Google Gemini, OpenRouter, Fireworks, Nebius, or any other OpenAI-compatible service with a model
that can use tools. The key is tried by asking which models it can use, and you choose one.

The key is encrypted and kept in a cookie that page scripts cannot read. The server uses it for your requests and does
not store it. Whoever runs the server could still read it, so use a key with a spending limit.

## Put it on a server of your own

```bash
curl -fsSL https://raw.githubusercontent.com/amit-ksh/three-wishes/main/install.sh | bash
```

One command, on a fresh Ubuntu 26.04 server that can start virtual machines, such as one on AWS or Azure. It takes the
server over. [SELF-HOSTING.md](SELF-HOSTING.md) has what it needs, and the commands to get one.

## Run it on your computer

```bash
pnpm install
docker build -t three-wishes-machine machine
pnpm start          # http://127.0.0.1:8080, and the workspace at /app
```

Needs Node 22.16 or later, and Docker: without `SANDBAR_URL`, containers stand in for machines, and the page says so. A
fork of a container has its files, and not what ran in it. `HOST_AI_PROVIDER=claude-cli` in `.env` uses the Claude Code
you are signed in to.

## Put it online

This is the hackathon's set-up: the workspace on a Fly Sprite, and its machines on a server.

1. **A server for the machines.** `bash scripts/check-server.sh` says whether it can run virtax, and changes nothing.
   `bash scripts/server.sh SANDBAR` sets it up. **It takes the server over**, so use one you can throw away.
2. **An HTTPS address for it.** `bash scripts/front.sh PUBLIC_ADDRESS`. No domain is needed: machines are named in a
   header, so one ordinary certificate does. It lets nobody in without the key, and keeps the key from the machines.
3. **A Custom API connector on Fly.** Base URL: that address. Token: sandbar's API key, as the header `X-Api-Key`.
   Allow the Sprite `three-wishes`.
4. **The Sprite.** `SANDBAR_URL=<the connector's gateway address> bash scripts/deploy-sprite.sh`. It prints the access
   code that people need.
5. **The other services,** as you like. Add the connectors Deepgram and Pinecone, and a Custom API one for
   `https://api.workos.com` with the WorkOS key as a Bearer token. Give the script `DEEPGRAM_URL`, `PINECONE_URL`
   and `WORKOS_URL`. It takes `BOX_CLIENT_ID` and `BOX_CLIENT_SECRET` from your `.env`.

## Safety

- The agent's commands run in a microVM. It reaches the internet, and not the network its server is in. No key is in it.
- **The access code is needed by everybody**, also with an AI key of their own: a task is a machine on your server.
- What an agent shows has no origin in the browser: no cookies, no storage, and no address to talk to but its own.
- **Anyone with the link to a result can use it and see it**, as with a shared document.
- Files are handed over as downloads and never opened on the workspace's own address.
- An address given for a custom AI cannot lead to a private network or to the connector gateway.
- Web pages and files can hold text that tries to lead the agent astray. It is told to treat it as material, which helps
  and is no guarantee. What it can do about it is limited to its machine.

## Tests

`pnpm test` needs nothing else. `scripts/real.ts` runs the whole workspace against real virtax machines, with an AI whose
answers are written down; CI makes a cluster for it on every push. `scripts/walk.ts` does real tasks through the page, and `scripts/film.ts`
films one.

**What was tried:** `scripts/real.ts` on real virtax machines, in CI, on a server on AWS, and from a Sprite through the
connector. The installer, in CI, on a fresh server. And real tasks on the Sprite with GLM-5.4 on Fireworks: an expense
tracker was done in 1 min 19 s, and a page that compares UPI and credit cards, with its sources, in 4 min. The two cost
$0.24 together. Of the AI providers, Fireworks alone was tried with a real key, and Claude through Claude Code.

## What was made when

All of this repository was made in December 2026, during Fly's Hack-mas and the virtax hackathon. sandbar is a project
of its own, made for the latter.

## License

Apache-2.0. The fonts are under the SIL Open Font License: see [NOTICE](NOTICE).
