"""L3 agent layer — LLM assistants over the deterministic engine.

Submodules:
  llm.py       provider access (Gemini, no SDK, graceful no-key state)
  filing.py    claim-filing assistant: free text -> structured draft
  copilot.py   reviewer copilot: case file -> recommendation + draft message
"""
