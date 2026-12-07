# Using the agent

The agent is the chat box at the bottom of the app. It reads your closet, the
fit on screen, and the reference photo, then changes the app for you.

Tool calls run in the browser, not on the server: the model returns a list of
actions, the client validates each one against your current data, and only then
does it apply. That is why every action is undoable and why a rejected action
comes back with a reason instead of half-applying.

## Things to ask for

**Build a look from scratch**

> I want to dress like a black cowboy.

The agent imports from Pinterest into your closet, then assigns items by body
part. It will not put a jeans photo in the shirt slot, and it will not use one
photo for three slots — each slot gets its own garment.

**Set the scene**

> Put me in a dusty desert at golden hour.

It generates the background, applies it to the fit, and re-renders so the scene
is in the image, not pasted behind it.

**Animate it**

> Turn that into a short video.

Eight seconds, from the look currently on stage.

**Adjust what exists**

> Swap the boots for something lighter.
> Make it a black-tie look instead.
> Retag that jacket.
> Delete this fit.

**Ask it questions**

> What's in my closet right now?
> Critique this fit.
> What would go with these jeans?

## How it decides

The agent sees a description of the app state — your items with their tags, the
slots currently filled, the look on stage, the background, your notes — and
returns actions from a fixed vocabulary. It cannot invent an action, and it
cannot spend more than the per-turn paid budget (`AGENT_MAX_PAID_ACTIONS_PER_TURN`,
default 3) on paid generations in one reply.

Paid actions are the ones that cost money: generating a look, a video, a
background, or retagging an item. Reading your closet, assigning items, and
changing the scene pointer are free.

## Voice

With `OPENAI_API_KEY` set, the mic button opens a realtime voice session to the
same agent. It gets the same state and the same tools, so anything you can type
you can say. There is no keyless fallback: without the key the button reports
that voice is not configured.

## When it says no

- *"That photo shows more than one garment"* — the picker refuses to use an
  outfit photo for a single slot. Pick one of its single pieces instead.
- *"No closet item matches that"* — the agent will import a piece that does,
  rather than substitute a wrong body part.
- A spend-cap error means the daily paid-generation limit was reached.
