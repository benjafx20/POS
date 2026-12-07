// Bloquea el zoom libre (pellizco, doble toque y Ctrl + rueda) en el POS y la pantalla cliente.
// El viewport ya lo pide con user-scalable=no, pero Safari en iPad/iPhone lo ignora: por eso también se hace aquí.
for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
  document.addEventListener(type, (event) => event.preventDefault(), { passive: false });
}
document.addEventListener("touchmove", (event) => {
  if (event.touches.length > 1) event.preventDefault();
}, { passive: false });
// El doble toque se bloquea con «touch-action: manipulation» en el CSS, sin perder toques rápidos en botones.
window.addEventListener("wheel", (event) => {
  if (event.ctrlKey) event.preventDefault();
}, { passive: false });
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && ["+", "-", "=", "0"].includes(event.key)) event.preventDefault();
});
