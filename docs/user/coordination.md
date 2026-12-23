# Coordinating threads

Coordination lets one thread lead others: it sees their status, sends them work, and gets their
results back. It works like a lead session that keeps track of the sessions it started.

## Start

- In the sidebar, right-click a thread and choose **Organize → Coordinate under…**, then pick the
  thread that should lead it. The header menu and the command palette have the same action.
- An agent can launch a new thread already under itself. It cannot put your other threads under
  anything; that stays your choice.

Threads under a coordinator show a link icon, and a coordinator shows how many threads it leads.
Open **Thread details → Coordination** (turn it on from the panel's menu or Settings → Appearance)
to see the coordinator, its threads, and their work.

## Send work and get results

From a coordinator's Coordination panel, choose **Assign work…**, pick a thread and write what to
do. The thread gets the instructions after whatever it is doing now. Its final reply comes back as
the result.

Results wait in the panel until you send them to the coordinator or mark them read. Turn on
**Wake this thread when a result arrives** to have each result sent to the coordinator as a message
instead; a coordinator that is busy gets it after its current turn.

Work that is still queued can be cancelled from the panel. Work that is already running cannot:
stop the thread itself to end it.

## Good to know

- A link gives no thread access to another thread's files, tools or settings.
- Trees go three levels deep: an overall coordinator, section coordinators under it, and their
  threads. Links can cross projects.
- **Show under…** only changes how the sidebar looks on this device. It is not a coordination link.
- In the sidebar, threads nest under the thread that leads them, up to three levels. A thread that
  would sit deeper starts its own family at the top level.
- Fold a thread to hide everything nested under it. The folded row counts the hidden threads and
  shows the most urgent status among them. Folds are saved on this device.
- To remove a thread from its coordinator, use **Stop coordination**.
- **Mark read** only clears the result from the unread count; it cannot be undone, and the result stays in the list.
