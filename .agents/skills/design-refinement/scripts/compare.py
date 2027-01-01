"""Compare independent design options. Reads one review JSON, writes only stdout."""
import argparse
import json
from decimal import Decimal
from pathlib import Path


PRIORITIES = {
    'cost': ('batch_cost', 'minutes', 'unique_parts', 'pieces'),
    'ease': ('process_count', 'special_steps', 'setups', 'minutes', 'unique_parts', 'batch_cost'),
    'bom': ('unique_parts', 'pieces', 'batch_cost', 'minutes'),
}


def number(value, minimum=0, integer=False):
    if type(value) not in (int, Decimal) or value < minimum or (integer and type(value) is not int):
        raise ValueError(f'invalid numeric input: {value!r}')
    return value


def names(values):
    if not isinstance(values, list) or any(not isinstance(v, str) or not v.strip() for v in values):
        raise ValueError('expected a list of names')
    return set(values)


def fields(row, allowed):
    if not isinstance(row, dict) or set(row) - set(allowed.split()):
        raise ValueError(f'invalid fields, expected subset of {allowed}: {row!r}')


def evaluate(data, changes):
    fields(changes, 'parts operations blocked_by')
    qty = {**data['baseline']['parts'], **changes.get('parts', {})}
    operations = {**data['baseline']['operations'], **changes.get('operations', {})}
    count = number(data['units'], 1, True)
    available = names(data['available'])
    blocked = names(changes.get('blocked_by', data['baseline'].get('blocked_by', [])))
    missing, orders, tools = [], {}, set()
    subtotal = Decimal(0)
    for key, amount in qty.items():
        item = data['catalog'][key]
        fields(item, 'price stock pack moq')
        pack = number(item.get('pack', 1), 1, True)
        need = number(amount, 0, True) * count - number(item.get('stock', 0), 0, True)
        if need <= 0:
            continue
        order = max(need, number(item.get('moq', 1), 1, True))
        orders[key] = ((order + pack - 1) // pack) * pack
        if item.get('price') is None:
            missing.append('price:' + key)
        else:
            subtotal += orders[key] * number(item['price'])
    processes = set()
    tagged = True
    minutes = setups = special = 0
    for key, op in operations.items():
        if op is None:
            if key not in data['baseline']['operations']:
                raise ValueError('unknown operation: ' + key)
            continue
        fields(op, 'tools setup_min unit_min special fee process')
        if 'process' not in op:
            tagged = False
        elif op['process'] is not None:
            processes.update(names([op['process']]))
        tools.update(names(op['tools']))
        if type(op['special']) is not bool:
            raise ValueError('special must be boolean')
        special += int(op['special'])
        setup = number(op['setup_min'])
        setups += int(setup > 0)
        minutes += setup + count * number(op['unit_min'])
        if op.get('fee') is None:
            missing.append('fee:' + key)
        else:
            subtotal += number(op['fee'])
    subtotal += Decimal(minutes) * number(data['hourly_rate']) / 60
    if not any(qty.values()):
        raise ValueError('empty assembly')
    blocked.update('unavailable:' + t for t in tools - available)
    cost = None if missing else subtotal
    if data.get('budget') is not None:
        if subtotal > number(data['budget']):
            blocked.add('over batch budget')
        elif missing:
            blocked.add('budget unverified')
    return dict(unique_parts=sum(v > 0 for v in qty.values()), pieces=sum(qty.values()),
                order_lines=len(orders), orders=orders, minutes=minutes, setups=setups,
                processes=sorted(processes) if tagged else None,
                process_count=len(processes) if tagged else None,
                special_steps=special, tools=sorted(tools), known_subtotal=subtotal,
                batch_cost=cost, missing=sorted(missing), blocked_by=sorted(blocked))


def compare(data):
    fields(data, 'revision units currency hourly_rate available priority budget catalog baseline options')
    fields(data['baseline'], 'parts operations blocked_by')
    priority = PRIORITIES[data['priority']]
    if not isinstance(data['options'], dict) or 'baseline' in data['options']:
        raise ValueError('options must map distinct names other than baseline to changes')
    rows = {'baseline': evaluate(data, data['baseline'])}
    for name, changes in data['options'].items():
        row = rows[name] = evaluate(data, changes)
        row['savings'] = (rows['baseline']['batch_cost'] - row['batch_cost']
                          if not (rows['baseline']['missing'] or row['missing']) else None)
    if any(row['processes'] is None for row in rows.values()):
        priority = tuple(k for k in priority if k != 'process_count')
    else:
        before = set(rows['baseline']['processes'])
        for row in rows.values():
            after = set(row['processes'])
            row['removed_processes'] = sorted(before - after)
            row['added_processes'] = sorted(after - before)
    eligible = [name for name, row in rows.items() if not row['blocked_by']]
    # A partial subtotal must never win against a fully priced alternative.
    keys = [k for k in priority if all(rows[n][k] is not None for n in eligible)]
    if priority[0] not in keys:
        keys = []
    ranking = sorted(eligible, key=lambda n: tuple(rows[n][k] for k in keys)) if keys else []
    return dict(revision=data['revision'], units=data['units'], currency=data['currency'],
                ranked_by=keys, ranking=ranking, results=rows)


def distinct(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate JSON key')
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('review', type=Path)
    args = parser.parse_args()
    try:
        data = json.loads(args.review.read_text(), parse_float=Decimal, object_pairs_hook=distinct)
        print(json.dumps(compare(data), indent=2, default=str))
    except (OSError, ValueError, KeyError, TypeError, ArithmeticError) as error:
        parser.error(f'check review inputs: {error}')
