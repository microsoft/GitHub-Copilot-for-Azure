from langgraph.graph import END, START, MessagesState, StateGraph


def respond(state: MessagesState) -> dict:
    return {"messages": [("assistant", f"Summary: {state['messages'][-1].content}")]}


builder = StateGraph(MessagesState)
builder.add_node("respond", respond)
builder.add_edge(START, "respond")
builder.add_edge("respond", END)
graph = builder.compile()
