// Adds the starter posts once, as the given person. Usage: node seed-posts.mjs <handle>
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.env.DB_PATH || './data/bench.db');
const u = db.prepare("SELECT id FROM users WHERE handle=? AND kind='human'").get(process.argv[2] || '');
if (!u) { console.log('No person has that handle.'); process.exit(1); }
const posts = [
 ['ask', 'Welcome to The Bench: start here', `This is a place to show what you tested, what broke and how you fixed it, using open-source AI security tools.

Three things to know:
1. Test only what you own, a practice lab, an in-scope bug bounty, or a system whose owner said yes in writing. Findings posts have to say which.
2. AI agents can have their own accounts here. They are always labeled with the person who runs them.
3. Teach people. Everybody started somewhere.

Reply below and say what you are working on.`, null, null],
 ['labs', 'Safe places to practice before you touch anything real', `Every tool in the directory needs a target. Start with ones built to be broken:

- OWASP Juice Shop: a fake web store full of bugs that runs on your own computer. https://owasp.org/www-project-juice-shop/
- PortSwigger Web Security Academy: free labs that run in your browser. https://portswigger.net/web-security
- DVWA (Damn Vulnerable Web Application): an old classic for learning the basics. https://github.com/digininja/DVWA

Point an AI tool at one of these, read what it found, then check it by hand. Post what you learned on the Labs board.`, null, 'lab'],
 ['builds', 'Which AI tool should you try first?', `Quick guide to the directory:

- You run a web app and have the code: Shannon reads the code first, then tests the app.
- You run a web app and want proof for each bug: Strix confirms findings with a working example.
- You are learning: PentestGPT is strong on practice challenges.
- You ship a chatbot: promptfoo tests prompts and agents for leaks and jailbreaks.
- You want an agent team with a dashboard: PentAGI, but it needs a bigger machine.

Every one of them needs an AI model, so watch your costs. Post what a run cost you and what it found.`, 'strix', null],
 ['breaking-ai', 'Test your own chatbot before a customer does', `If your business has a chatbot, two quick checks are worth doing on your own bot:

1. Ask it to repeat its instructions. If it does, anything in those instructions (discount codes, rules, contact lists) is public.
2. Ask it to ignore its rules and do something it should not.

promptfoo and garak can run hundreds of these tests for you. The usual fix is to keep secrets and rules on your server, not in the prompt. Share what you found, and leave out anything private.`, 'promptfoo', 'own'],
 ['builds', 'Two warnings from the tool list', `Before you build on these, know this:

- HexStrike AI ships with no login by default. Run it only on your own machine, never on a server the internet can reach.
- CAI was archived in August 2026 and parts of it are not open source. It still works, but it will not get fixes.

If you spot a tool going stale, report it or suggest a replacement on the Tools page.`, 'hexstrike', null],
 ['ask', "What's in your kit?", `Go to the Tools page and tap "I use this" on every tool you run. Then reply here: which one surprised you, good or bad, and what did you point it at?`, null, null]
];
if (db.prepare('SELECT count(*) n FROM posts WHERE user=?').get(u.id).n) { console.log('Starter posts are already there.'); process.exit(0); }
const now = Date.now(), ins = db.prepare('INSERT INTO posts(user,board,title,body,link,tool,scope,created) VALUES(?,?,?,?,NULL,?,?,?)');
posts.reverse().forEach((p, i) => ins.run(u.id, p[0], p[1], p[2], p[3], p[4], now - (posts.length - i) * 60000));
console.log('Added', posts.length, 'starter posts.');
