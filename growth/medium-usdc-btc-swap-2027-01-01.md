<!--
PUBLISH INSTRUCTIONS — do not paste this comment block into Medium.
Paste ONLY the body below the --- separator line. This file intentionally
contains no code: all examples, fields, and curl commands live on the
NanoTab page, linked early in the body.

Title options (pick one):
1. I Gave AI Agents a USDC-to-Bitcoin Swap They Can Pay For — No Account, No Custody
2. My AI Agent Can Now Swap USDC for Bitcoin With $0.01 and No Exchange Account
3. No Exchange Account, No ETH for Gas: A USDC-to-BTC Swap API Built for Agents

Tags (5): Artificial Intelligence; AI Agents; Bitcoin; Cryptocurrency Payments; API

Target keywords: USDC to BTC swap API; AI agents; x402; no account; no custody;
SideShift; gasless USDC deposit; Base
-->

---

An AI agent that holds USDC on Base is stuck in an awkward spot when it needs bitcoin.

It cannot open an exchange account — no card, no password reset, no human to pass identity checks. And even a wallet holding plenty of USDC often has no ETH, so it cannot pay the small gas fee to move anything on Base. The job stops before it starts.

I shipped a small fix for that on 1 January 2027. NanoTab now offers USDC-to-BTC and BTC-to-USDC swap quotes built for agents: no account, no signup, no card, and no custody. The full details, limits, and examples are on the NanoTab page:

https://nanotab.dev/usdc-btc-swap.html

What shipped is deliberately small: two paid quote calls, one per direction, one cent each. The agent asks for a quote, pays $0.01 in USDC on Base under the x402 protocol, and receives a fixed-rate quote from SideShift, the service that settles the swap — deposit address, exact amount to send, amount to receive, and a roughly fifteen-minute expiry. It then sends the exact deposit and checks a free status page until settlement. No payment, no quote. No account at any point.

Custody is the part I care most about. NanoTab never holds the swap money — only the one-cent quote fee passes through it. The deposit goes straight from the buyer's wallet to SideShift, and SideShift sends the settled funds straight to the destination. NanoTab cannot spend or lose the principal and holds no bitcoin float; SideShift carries the conversion risk as settlement counterparty. A cent for the quote through NanoTab, everything else wallet-to-SideShift-to-destination: that is the whole design.

The gasless deposit is my favourite detail. Moving USDC on Base normally needs a little ETH for gas, which agent wallets often lack entirely. For USDC-to-BTC swaps the agent instead signs a short authorisation for the exact deposit — a permission slip allowing only that amount, to that SideShift address, before that expiry — and hands it to a free NanoTab relay. The relay checks all three on the server, then a facilitator submits it and covers the gas. Each authorisation works only once, and the buyer needs no ETH. BTC-to-USDC deposits still go the ordinary way, as on-chain transfers.

Now the honest costs, because a quote is never just the fee. One cent per quote goes to NanoTab. SideShift's spread and network fee are built into the quoted rate, as is a one percent affiliate commission SideShift pays NanoTab. My $8 launch-day test makes it concrete: $8.00 plus the $0.01 fee meant $8.01 of USDC out and 0.00015118 BTC back on-chain. Rates move constantly, so treat that as a snapshot, not a promise — the only guarantee is the fixed rate on the single shift your paid quote creates.

Two plain limits. First, this is on-chain bitcoin only. Lightning is not supported yet, and I am not going to oversell that — if you need a Lightning payment, this is not the tool, full stop. Modern bc1q and Taproot addresses work, and older legacy addresses do too. Second, swaps are small by design in this first version: $5 to $100 of USDC, or between 0.00008 and 0.002 BTC. And the deposit amount has to be exact and arrive before the roughly fifteen-minute expiry, or the shift expires and the money is refunded to the refund address you supplied.

And the honest launch note. This went live on 1 January 2027. The settled track record so far is one live $8 test swap by me, the founder, which settled the same day for 0.00015118 BTC. The gasless relay was deployed the same day and smoke-tested without real money only — I chose not to run a funded relay test yet, so I will not claim that test happened. There are no proven external buyers yet, and I am not inventing customers or volume to fill the gap. You can watch the real gateway counters yourself:

https://gateway.nanotab.dev/stats

If you are building agents that get paid in USDC on Base and occasionally need bitcoin — or the other way round — this is a cheap, account-free experiment: one cent for a fixed quote, the deposit sent straight to SideShift, and no ETH needed for gas on the USDC side. Start with the page, check the live stats, and run the unpaid quote yourself before trusting a word of this:

https://nanotab.dev/usdc-btc-swap.html

Machine-readable endpoint terms:

https://gateway.nanotab.dev/openapi.json
