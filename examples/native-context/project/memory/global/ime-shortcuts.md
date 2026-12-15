---
title: Keyboard shortcut during IME composition failure
tags: [keyboard, ime, composition]
---
Guard the Enter keyboard shortcut with event.isComposing.
Otherwise submitting the form interrupts IME composition.
