# Changelog (one line per change: date · file · what · why)

- 2026-11-23 · README/TEMPLATE/INDEX · lab created · user asked Hermes to self-improve by writing its own skills and scripts
- 2026-11-24: watchdog probes placement.example.edu; portal-down alert + phone call on recovery (user request). call-me CLI gains --origin.
- 2026-11-25: schedule_message / list_messages / cancel_message (placement-tracker/src/outbox.mjs): timed WhatsApp messages to other people, only when the user's own self-chat message contains the number and exact text; sent by the calls tick via the collector send socket; echoed to self-chat.
