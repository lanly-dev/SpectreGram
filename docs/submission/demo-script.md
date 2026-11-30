# Demo video script — DRAFT (target 2:15, hard limit under 3:00)

> Draft for the maintainer. Record the **installed desktop app** on the machine it was
> built on, upload to YouTube as **public**. Check the exact review-length note on the
> Devpost form and keep everything that matters inside it.

## Rules for the footage

- No copyrighted music. Use audio you made, or CC0 / public-domain audio. Do not play
  commercial tracks, even briefly. Keep playback off.
- No third-party logos or trademarks on screen.
- Show the real app, as released. No features that are not in the build.
- Start with the app already open. Do not film installing or loading.
- Do not type live. Use the dice button, or paste text. Jump-cut every load and pause.
- One strong example per point. Do not repeat a feature.
- Use short on-screen text for each point. Record in short clips so one part can be redone.

## You need before recording

- A **fake lossless file**: a lossy MP3 you may use, copied to a `.flac` name. The
  verdict reads the cutoff, not the name. In testing, a 128 kbps MP3 gave a cutoff near
  16.8 kHz and a "costume" verdict.
- A **genuine lossless file** you own. [MAINTAINER: no genuine FLAC has been measured
  yet. Check how it reads before you record. A genuine 44.1 kHz file can read
  "inconclusive" on a 48 kHz device. If it does, say so on camera.]
- A **folder** of a few test files for the scan, ready to open.

## Shot list

| Time | Show | On-screen text | Say |
|---|---|---|---|
| 0:00 | Drop the fake `.flac` onto the app. The spectrogram appears and the COSTUME stamp lands. | "Claims FLAC. Is it?" | "This file says it's lossless. SpectreGram says it's a 128k MP3 in a costume." |
| 0:12 | The graph, zoomed on the hard cutoff near 16 kHz | "Sound stops at about 16 kHz" | "Spek taught us to read this by eye. Now it tells you, as an estimate." |
| 0:22 | Drop the genuine file. Wide spectrum, verdict. | "The real thing" | "A genuine file reaches the top of the spectrum." |
| 0:35 | Open the folder, click Scan, click Reveal. Show the drumroll and the rating card. | "Check a whole library" | "I have hundreds of albums left to check. This does it for me, and gives the collection a rating." |
| 1:00 | Save report. Show the Markdown file for a moment. | "Saved as a report" | "Every file, one verdict each." |
| 1:10 | The Haunt dialog: press the dice button, generate, open the result's spectrogram. | "Hide a message in the sound" | "For fun: write words into the spectrogram. A check refuses anything that would change the verdict." |
| 1:35 | **Kiro on screen.** Show the `.kiro/specs/` folder, open one `requirements.md`, then the steering folder and the hook file. | "Built spec-first with Kiro" | "I wrote the spec before the code, kept the rules in steering, and a hook reminded every agent session of them." |
| 2:00 | A short scroll through the Releases page. | "Windows, Linux, macOS. Open source, MIT." | "Download it from GitHub. Everything runs on your machine." |
| 2:10 | End card: SpectreGram, Kiroween 2026, Resurrection | | |

## If you run long

Cut the report-saving shot first, then the spectral message. The fake-versus-genuine
contrast, the folder reveal and the Kiro shot are the story and must stay.
