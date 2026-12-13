/* The build kit's two head lines, kept in a file because vercel.json's Content-Security-Policy allows
   scripts from this site only: the hero's words wait for motion.js (700 ms at most), and the moments'
   guard. */
document.documentElement.classList.add('m-enter');
setTimeout(function () { document.documentElement.classList.add('m-enter-done'); }, 700);
document.documentElement.classList.add('mo-js');
setTimeout(function () { document.documentElement.classList.add('mo-safe'); }, 2500);
