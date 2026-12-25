# Validation study

The question this answers: **when RefLight gives a verdict, how often do real referees agree, and does the same video get the same answer every time?**

## What you need

1. A folder of single-lift videos, filmed from the 45-degree referee position.
2. A spreadsheet saved as CSV with one row per video:

| file | decision | reason | load | angle |
| --- | --- | --- | --- | --- |
| lift001.mp4 | good | | 120kg | |
| lift002.mp4 | no_lift | pause | 135kg | |
| lift003.mp4 | no_lift | uneven lockout | 140kg | |

- `decision` is the referees' majority call: `good` or `no_lift`.
- `reason` is why it was failed. Use the same few words each time (pause, chest touch, uneven lockout, downward movement, body position) so results group properly.
- `load` and `angle` are optional. Angle defaults to the 45-degree referee angle.

Aim for at least 150 lifts, with every failure reason represented, not mostly good lifts.

## Running it

```
ANTHROPIC_API_KEY=your-key npm run validate -- --csv lifts.csv --videos ./videos --runs 5 --out ./validation-results
```

Each video is analysed `--runs` times. Every run costs two AI calls, so 150 lifts at 5 runs is 1,500 calls. Start with 10 lifts to check the setup.

To test a different model, add `ANTHROPIC_MODEL=model-name` in front. Run the same set on the current and the candidate model and compare the two summaries before switching.

## Reading the summary

| Line | What it means | Suggested launch gate |
| --- | --- | --- |
| Agreement when decisive | When RefLight says Green or Red, how often the referees agreed | 85% or better |
| False greens | Referees said no lift, RefLight said Green. The error that costs an athlete a lift | under 10% |
| No-lifts flagged | Failed lifts that got Amber or Red | as high as possible |
| Good lifts called Red | False alarms | low |
| Consistency | Same verdict on every run of the same video | 95% or better |

The gates are a starting suggestion. Set your own before you look at the results.

`runs.csv` holds every individual run with its rule-by-rule statuses, for digging into where it goes wrong.

Do not commit athlete videos or the results folder to GitHub.
