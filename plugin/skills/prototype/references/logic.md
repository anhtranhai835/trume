# Prototype a state model

Create one standalone HTML file with inline script and styling. Write the question at the top in the project's domain language so someone can open the file and try it without the conversation or a dev server.

Put the model in a pure reducer, an explicit state machine, or a few pure functions, depending on the question. The UI calls the model and renders its output. Keep DOM and persistence out of the model so the validated transition or data shape can inform the spec.

Render the relevant state in readable fields after every action. Offer buttons for each action and a few guided scenarios that reset to known starting states. Cover the normal path, the uncertain boundary and a disallowed transition when relevant. Show which state changed and why. Record which scenario answered the question and which assumptions still need the user's decision.
