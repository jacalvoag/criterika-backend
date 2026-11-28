# Decisiones de sesión después de los bloqueos

El refresh de jugador y administrador transmite el reloj del caso de uso al repositorio, que comprueba el vencimiento después de bloquear cuenta y sesión. La emisión usa nuevamente la hora posterior a esa espera y respeta el vencimiento absoluto existente. La reutilización y el logout administrativo también pasan el reloj, sin congelarlo antes del bloqueo.

La reautenticación lee la hora después de bloquear la cuenta; la evidencia y la ventana de cinco minutos devueltas usan ese mismo instante. El hash observado antes de Argon2id sigue comparándose bajo bloqueo. Una sesión vencida mientras se esperaba no queda confirmada.

El cambio de contraseña conserva Argon2id fuera de los bloqueos y vuelve a leer la credencial con bloqueo de cuenta antes de comprobar la sesión activa. El orden cuenta → sesión se comparte con las revocaciones. Una revocación confirmada antes de obtener ese bloqueo impide cambiar la contraseña.

No se cambian las duraciones, los roles, las restricciones de cuenta ni los contratos HTTP. Las pruebas cubren vencimiento durante la espera, ausencia de emisión, conservación del verificador de refresh, reautenticación rechazada y sesión revocada durante el cambio de contraseña. Las comprobaciones de persistencia usan PostgreSQL local y un login limitado distinto del operador.
