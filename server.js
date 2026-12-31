const express = require("express");
const cheerio = require("cheerio");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static("public"));

function parseResultLine(line) {
  const cleaned = line.replace(/\s+/g, " ").trim();

  // The original spot can be written as "7.", "7 ", or directly
  // beside an emoji ("7🦎"). Keep placement separate from spot.
  const match = cleaned.match(/^(\d{1,2})\.\s*(\d{1,2})(?:[.,]\s*|\s+|(?=[^\x00-\x7F]))(.+)$/u);
  if (match) {
    const placement = Number(match[1]);
    const spot = Number(match[2]);
    const name = match[3].trim();
    if (placement >= 1 && placement <= 10 && spot >= 1 && spot <= 10 && name) {
      return { placement, spot, originalNumber: spot, name };
    }
  }

  const fallback = cleaned.match(/^(\d{1,2})\.\s*(.+)$/);
  if (fallback) {
    const placement = Number(fallback[1]);
    if (placement >= 1 && placement <= 10) {
      return { placement, spot: null, originalNumber: null, name: fallback[2].trim() };
    }
  }
  return null;
}

async function loadVerifyPage(verifyUrl) {
  if (!verifyUrl || !verifyUrl.startsWith("https://giveaways.random.org/verify/")) {
    throw new Error("Please enter a valid RANDOM.ORG giveaway verify link.");
  }

  const response = await fetch(verifyUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 CashCalculatorBot"
    }
  });

  if (!response.ok) {
    throw new Error("Could not load RANDOM.ORG verify page.");
  }

  const html = await response.text();
  const $ = cheerio.load(html);

  return $("body")
    .text()
    .replace(/\r/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[ ]{2,}/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function parseRounds(bodyText) {
  const lines = bodyText.split("\n").map(x => x.trim()).filter(Boolean);
  const rounds = [];
  const initialSpots = {};

  for (let i = 0; i < lines.length; i++) {
    const roundMatch = lines[i].match(/Result of Round #(\d+)/i);
    if (!roundMatch) continue;

    const roundNumber = Number(roundMatch[1]);
    const entries = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (/Result of Round #(\d+)/i.test(lines[j])) break;
      const parsed = parseResultLine(lines[j]);
      if (parsed) entries.push(parsed);
    }
    if (entries.length) rounds.push({ round: roundNumber, entries });
  }

  if (!rounds.length) {
    throw new Error("No RANDOM.ORG rounds could be read. Check the verify link.");
  }

  // Map the original 1–10 spots from the earliest complete round.
  const firstComplete = rounds.find(r =>
    r.entries.length === 10 &&
    new Set(r.entries.map(e => e.placement)).size === 10 &&
    r.entries.every(e => e.spot >= 1 && e.spot <= 10) &&
    new Set(r.entries.map(e => e.spot)).size === 10
  );
  if (firstComplete) {
    for (const entry of firstComplete.entries) initialSpots[entry.spot] = entry.name;
  }

  // Never return invented winners or silent null spots: either the original
  // number is explicit or the name uniquely identifies an assigned spot.
  for (const round of rounds) {
    const seenPlacements = new Set();
    for (const entry of round.entries) {
      if (seenPlacements.has(entry.placement)) {
        throw new Error(`Duplicate placement in round ${round.round}.`);
      }
      seenPlacements.add(entry.placement);
      if (entry.spot === null) {
        // Some RANDOM.ORG pages present "7 🦎" as a name-like field.
        // Recover the original spot before trying name-based lookup.
        const embeddedSpot = entry.name.match(/^(10|[1-9])(?:\.\s*|\s+|(?=[^\x00-\x7F]))(.+)$/u);
        if (embeddedSpot && embeddedSpot[2].trim()) {
          entry.spot = Number(embeddedSpot[1]);
          entry.originalNumber = entry.spot;
          entry.name = embeddedSpot[2].trim();
        }
      }
      if (entry.spot === null) {
        const candidates = Object.entries(initialSpots)
          .filter(([, name]) => name === entry.name)
          .map(([spot]) => Number(spot));
        if (candidates.length !== 1) {
          throw new Error(`Cannot determine assigned number for "${entry.name}" in round ${round.round}.`);
        }
        entry.spot = candidates[0];
        entry.originalNumber = candidates[0];
      }
      if (!initialSpots[entry.spot]) initialSpots[entry.spot] = entry.name;
    }
  }

  // A full game has ten entries per round. Incomplete parsing would
  // otherwise create convincing-looking but incorrect jackpot totals.
  for (const round of rounds) {
    if (round.entries.length !== 10 || new Set(round.entries.map(e => e.spot)).size !== 10) {
      throw new Error(`Round ${round.round} did not contain 10 distinct assigned numbers. Results were not calculated.`);
    }
  }
  if (Object.keys(initialSpots).length !== 10) {
    throw new Error("Could not identify all 10 assigned numbers. Results were not calculated.");
  }

  rounds.sort((a, b) => a.round - b.round);
  return { rounds, initialSpots };
}

// Main DUST Jackpot endpoint
app.get("/api/verify", async (req, res) => {
  try {
    const verifyUrl = req.query.url;
    const bodyText = await loadVerifyPage(verifyUrl);
    const parsed = parseRounds(bodyText);

    const winners = [];
    const winnerRounds = [];

    parsed.rounds.forEach(round => {
      const winner = round.entries.find(x => x.placement === 1);

      if (winner) {
        winners.push(winner.name);

        winnerRounds.push({
          round: round.round,
          winner: winner.name,
          name: winner.name,
          spot: winner.spot,
          originalNumber: winner.originalNumber
        });
      }
    });

    res.json({
      verifyUrl,
      count: winners.length,
      winners,
      rounds: winnerRounds,
      initialSpots: parsed.initialSpots,
      rawPreview: bodyText.slice(0, 2000)
    });
  } catch (err) {
    res.status(500).json({
      error: err.message || "Server error reading verify link."
    });
  }
});

// TenTopper endpoint
app.get("/api/tentopper", async (req, res) => {
  try {
    const verifyUrl = req.query.url;
    const bodyText = await loadVerifyPage(verifyUrl);
    const parsed = parseRounds(bodyText);

    // TenTopper only needs first 10 rounds.
    const rounds = parsed.rounds.slice(0, 10);

    const topResults = [];
    const damageResults = [];

    rounds.forEach(round => {
      const sorted = round.entries.slice().sort((a, b) => a.placement - b.placement);

      // Top spot = placement #1 in each round.
      const top = sorted.find(x => x.placement === 1);

      // Damages = placement #10 in each round.
      const damage = sorted.find(x => x.placement === 10);

      if (top) {
        topResults.push({
          round: round.round,
          name: top.name,
          spot: top.spot,
          originalNumber: top.originalNumber
        });
      }

      if (damage) {
        damageResults.push({
          round: round.round,
          name: damage.name,
          spot: damage.spot,
          originalNumber: damage.originalNumber
        });
      }
    });

    res.json({
      verifyUrl,
      roundCount: rounds.length,
      topResults,
      damageResults,
      initialSpots: parsed.initialSpots
    });
  } catch (err) {
    res.status(500).json({
      error: err.message || "Server error reading verify link."
    });
  }
});

// Backward compatibility if an older TenTopper file calls /api/tt
app.get("/api/tt", async (req, res) => {
  try {
    const verifyUrl = req.query.url;
    const bottomCount = Math.max(1, Math.min(5, Number(req.query.bottom || 1)));

    const bodyText = await loadVerifyPage(verifyUrl);
    const parsed = parseRounds(bodyText);

    const topList = [];
    const bottomList = [];
    const bottomTally = {};

    parsed.rounds.forEach(round => {
      const sorted = round.entries.slice().sort((a, b) => a.placement - b.placement);
      const top = sorted.find(x => x.placement === 1);

      if (top) {
        topList.push({
          round: round.round,
          spot: top.spot,
          name: top.name
        });
      }

      const bottomEntries = sorted.slice(-bottomCount);

      bottomEntries.forEach(entry => {
        bottomList.push({
          round: round.round,
          spot: entry.spot,
          placement: entry.placement,
          name: entry.name
        });

        if (!bottomTally[entry.name]) {
          bottomTally[entry.name] = 0;
        }

        bottomTally[entry.name]++;
      });
    });

    res.json({
      verifyUrl,
      bottomCount,
      roundCount: parsed.rounds.length,
      topList,
      bottomList,
      bottomTally,
      initialSpots: parsed.initialSpots
    });
  } catch (err) {
    res.status(500).json({
      error: err.message || "Server error reading verify link."
    });
  }
});

app.listen(PORT, () => {
  console.log(`Calculator running on port ${PORT}`);
});
