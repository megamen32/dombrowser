import {readConfig, makeFixture, showBootFailure} from './fixture-common.js';

function start() {
  const fixture = makeFixture('page-two', readConfig(), {counter: 0, input: ''});
  const input = document.getElementById('page-two-input');
  const render = () => {const state = fixture.snapshot(); document.getElementById('page-two-result').textContent = `counter=${state.counter}; input=${JSON.stringify(state.input)}`;};
  input.addEventListener('input', event => {fixture.update({input: input.value}); render(); fixture.action('page-two-input', event, {value: input.value});});
  document.getElementById('page-two-button').addEventListener('click', event => {
    const counter = fixture.snapshot().counter + 1; fixture.update({counter}); render(); fixture.action('page-two-increment', event, {counter});
  });
  document.getElementById('history-back').addEventListener('click', event => {fixture.action('history-back', event); history.back();});
  document.getElementById('return-home').addEventListener('click', event => fixture.action('return-home', event, {path: '/index.html'}));
  document.getElementById('reload-document').addEventListener('click', event => {fixture.action('reload-document', event); location.reload();});
  fixture.ready();
}

try {start();} catch (error) {showBootFailure(error);}
