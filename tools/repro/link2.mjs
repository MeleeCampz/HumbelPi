let s = '';
for (let i = 0; i < 5000; i++) {
  s += '\x1b[1;35mtime ' + i + '\x1b[0m  \x1b]8;;file:///C:/Repos/x' + i + '.ts\u0007'
     + 'x' + i + '.ts' + '\x1b]8;;\u0007  \x1b[32mok\x1b[0m\n';
}
process.stdout.write(s);
