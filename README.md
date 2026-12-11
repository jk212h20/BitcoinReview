<div align="center">

<img src="public/images/bitcoin-roatan-logo.png" alt="Bitcoin Roatán" width="120">

# Bitcoin Reviews Raffle 🦜⚡

**Review places on Roatán. Win Bitcoin.**

Pay a local shop in Bitcoin, write an honest review, and get a ticket in a community-funded raffle. The winner is picked by the Bitcoin blockchain itself. 🏝️🟠

[🌐 bitcoinreviewsraffle.com](https://bitcoinreviewsraffle.com) · [✍️ Submit a review](https://bitcoinreviewsraffle.com/submit) · [🧭 How it works](https://bitcoinreviewsraffle.com/how-it-works) · [🏪 Merchants](https://bitcoinreviewsraffle.com/merchants) · [🎰 Past raffles](https://bitcoinreviewsraffle.com/raffles)

<br>

<a href="https://bitcoinreviewsraffle.com"><img src="public/images/og-card.jpg" alt="Bitcoin Reviews Raffle: a macaw next to a map pin with a Bitcoin symbol over a stilt house on Roatán. Review places on Roatán. Win Bitcoin." width="820"></a>

</div>

---

## 👋 What is this?

Roatán is an island with a growing number of places that take Bitcoin. Most visitors never find out, and most shops never hear that anyone used it.

The Reviews Raffle fixes both with one small game:

- 🛍️ **You** spend Bitcoin at a local business and leave an honest review.
- 🎟️ **You** get a raffle ticket for it.
- 🏪 **The shop** gets a real review that says "I paid with Bitcoin here", which is the best advert for the next customer.
- 🏝️ **The island** gets more Bitcoin payments, because now there is a reason to try.

Every two weeks or so, one ticket wins **half of the prize pool**. The other half stays in the pool, so it keeps growing. The pool is paid for by the community, not by a company.

<div align="center">
<a href="https://bitcoinreviewsraffle.com"><img src=".github/readme/home-hero.jpg" alt="The home page of bitcoinreviewsraffle.com: the next prize in sats, the next raffle block and a countdown to the draw" width="820"></a>
</div>

## 🎟️ How to play

1. 🛒 **Pay in Bitcoin** at a participating shop, restaurant or tour on Roatán. On-chain or Lightning, both work.
2. ⭐ **Write an honest review** on Google Maps or Tripadvisor. Say that you paid with Bitcoin.
3. 📨 **[Submit the link](https://bitcoinreviewsraffle.com/submit)** with your email. A Lightning address is optional.
4. ✅ **We check it.** A real person confirms that it is a genuine review of a Bitcoin payment, then your ticket counts.
5. 🏆 **The draw happens by itself** when Bitcoin reaches the next difficulty-adjustment block. A winner gets an email with a claim link and collects the prize with any Lightning wallet.

Reviewed three different shops? That is three tickets. 🎲

Not sure which shops take Bitcoin? Open the **[merchant list](https://bitcoinreviewsraffle.com/merchants)**.

<table>
<tr>
<td align="center"><img src=".github/readme/home-mobile.jpg" alt="The home page on a phone" width="260"></td>
<td align="center"><img src=".github/readme/submit-mobile.jpg" alt="The submit form on a phone, with a merchant already filled in" width="260"></td>
</tr>
<tr>
<td align="center"><sub>Works on a phone, which is where you will use it</sub></td>
<td align="center"><sub>A merchant link can fill the form in for you</sub></td>
</tr>
</table>

## 🔍 Why you can trust the draw

Nobody picks the winner, not even us.

- ⛓️ Bitcoin adjusts its mining difficulty every **2,016 blocks** (about two weeks).
- 🎲 The hash of that block is a number nobody can predict or control.
- 🧮 The winning ticket is `block hash mod number of tickets`. Tickets are ordered by ID.
- 🔎 Every past raffle on the [results page](https://bitcoinreviewsraffle.com/raffles) shows the block, the hash and the sum. Check it on [mempool.space](https://mempool.space) and do the maths yourself.

## 🙌 How to get involved

- 🛍️ **Visiting Roatán, or live here?** Pay in Bitcoin, write a review, [submit it](https://bitcoinreviewsraffle.com/submit). That is the whole game.
- 🏪 **Run a business that takes Bitcoin?** List it for free on [bitcoinmap.app](https://bitcoinmap.app/adicionar), a community map of places that accept Bitcoin. Then tell your customers about the raffle: every review is free advertising. Your shop is missing from our list? [Open an issue](https://github.com/jk212h20/BitcoinReview/issues/new/choose) and we will look.
- ⚡ **Want a bigger prize?** Add sats to the pool. The [home page](https://bitcoinreviewsraffle.com/#donate) has an on-chain address and a Lightning invoice. Every sat goes into the pool.
- 🤝 **A business or an organization?** Add sats to the pool, then [open an issue](https://github.com/jk212h20/BitcoinReview/issues/new/choose) to get your name and logo on the home page as a Pool Partner.
- 🐛 **Found a bug or have an idea?** [Open an issue](https://github.com/jk212h20/BitcoinReview/issues/new/choose). There are templates for bugs, features, content and design.
- 💻 **A developer?** Pull requests are welcome. Start with [DEVELOPMENT.md](DEVELOPMENT.md).
- 📣 **Tell a friend.** Sharing the link is the cheapest way to grow the pool.

## 🤝 Pool Partners

These organizations are shown on the home page as partners of the raffle. The bigger the pool, the bigger the prize.

<div align="center">
<img src=".github/readme/pool-partners.jpg" alt="Three cards from the home page: the Bitcoin Roatán, Bitcoin District and AmityAge logos with a short description each" width="760">
</div>

- 🌐 [Bitcoin Roatán](https://bitcoinroatan.info): community and map of Bitcoin places on the island
- 🏘️ [Bitcoin District](https://thebitcoindistrict.com): Bitcoin ecosystem within Próspera
- 🎓 [AmityAge](https://www.amityage.com/bitcoin-center-roatan): Bitcoin Center Roatán, mining and education

## 🧱 Under the hood

A small Node.js and Express app with server-rendered pages and a SQLite database. Bitcoin block data comes from [mempool.space](https://mempool.space), merchants come from [BTCMap](https://btcmap.org), and prizes go out over Lightning. It runs on Railway.

Setup, environment variables, the draw logic, deployment and release rules are all in **[DEVELOPMENT.md](DEVELOPMENT.md)**.

## 🔗 Links

- 🌐 [bitcoinreviewsraffle.com](https://bitcoinreviewsraffle.com)
- 🏝️ [Bitcoin Roatán](https://bitcoinroatan.info)
- 🗺️ [bitcoinmap.app](https://bitcoinmap.app)
- 🔎 [mempool.space](https://mempool.space)

## 📄 License

MIT. Made with ⚡ in Roatán 🌴
