import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Chat } from "./Chat.tsx";
import { Team } from "./Team.tsx";
import "./style.css";
function App() {
  const [team, setTeam] = useState(location.hash === "#team");
  useEffect(() => { const f = () => setTeam(location.hash === "#team"); addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  return team ? <Team /> : <Chat />;
}
createRoot(document.getElementById("root")!).render(<App />);
