/* Phones: "visual", "hide info" and "about" leave the picture and sit in a slim bar under the station */
(() => {
  const station = document.querySelector('.station');
  const wrapper = document.getElementById('viz-wrapper');
  const btns = ['cycle-vis-btn', 'explain-btn', 'toggle-sidebar'].map(id => document.getElementById(id)).filter(Boolean);
  if (!station || !wrapper || !btns.length) return;
  const home = btns[0].parentNode; // .viz-tools, top-right of the picture
  const bar = document.createElement('div');
  bar.className = 'station-bar';
  const mq = matchMedia('(max-width: 820px)');
  function place() {
    if (mq.matches) { btns.forEach(b => bar.appendChild(b)); station.appendChild(bar); }
    else { btns.forEach(b => home.appendChild(b)); bar.remove(); }
  }
  mq.addEventListener('change', place);
  place();
})();
