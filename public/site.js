const $ = (id) => document.getElementById(id);

// Links to tasks from when the workspace was the first page
if (location.hash.startsWith("#/")) location.replace(`/app${location.hash}`);

// The wish waits in the workspace's message box, where the workspace asks for what is still missing.
$("wish").addEventListener("submit", (event) => {
  event.preventDefault();
  sessionStorage.setItem("new", $("wish-text").value.trim());
  location.href = "/app";
});

$("play").addEventListener("click", () => {
  const film = document.createElement("iframe");
  film.src = "https://www.youtube-nocookie.com/embed/ngbGS7AlnSE?autoplay=1&rel=0";
  film.title = "Demo video of Three Wishes";
  film.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
  film.allowFullscreen = true;
  // YouTube plays nothing for a page that does not say where it is.
  film.referrerPolicy = "strict-origin-when-cross-origin";
  const stage = document.createElement("div");
  stage.className = "play";
  stage.append(film);
  $("play").replaceWith(stage);
}, { once: true });

$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("command").textContent);
    $("copy").lastChild.textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("command"));
    $("copy").lastChild.textContent = "Selected: copy it with your keyboard";
  }
});
