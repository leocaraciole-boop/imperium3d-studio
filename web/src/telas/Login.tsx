import { useState } from "react";
import { supabase } from "../lib/supabase";

export default function Login() {
  const [email, setEmail] = useState("");
  const [msg, setMsg] = useState("");
  async function entrar(e: React.FormEvent) {
    e.preventDefault();
    const { error } = await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: window.location.origin } });
    setMsg(error ? `Erro: ${error.message}` : "Enviamos um link de acesso para o seu e-mail.");
  }
  return (
    <main className="caixa">
      <h1>Imperium 3D Studio</h1>
      <p>Entre com seu e-mail. Você recebe um link de acesso, sem senha.</p>
      <form onSubmit={entrar}>
        <input type="email" required placeholder="seu@email.com" value={email} onChange={(e) => setEmail(e.target.value)} />
        <button type="submit">Receber link</button>
      </form>
      {msg && <p>{msg}</p>}
    </main>
  );
}
