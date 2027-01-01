import json
import unittest
from decimal import Decimal
from pathlib import Path

from compare import compare, distinct


class ReviewTest(unittest.TestCase):
    def setUp(self):
        path = Path(__file__).resolve().parents[1] / 'example.json'
        self.data = json.loads(path.read_text(), parse_float=Decimal, object_pairs_hook=distinct)

    def test_batch_and_independent_changes(self):
        report = compare(self.data)
        self.assertEqual(report['ranking'], ['one length', 'baseline'])
        rows = report['results']
        self.assertEqual(rows['baseline']['orders'], {'M3x8': 10, 'M3x10': 10})
        self.assertEqual(rows['one length']['orders'], {'M3x10': 15})
        self.assertEqual(rows['one length']['savings'], Decimal('2.90'))
        self.assertEqual(rows['rivet']['minutes'], 4)
        self.assertIn('unavailable:rivet gun', rows['rivet']['blocked_by'])

    def test_priority_and_stock(self):
        self.data['units'] = 1
        self.data['hourly_rate'] = 0
        self.data['catalog']['M3x10']['stock'] = 2
        self.assertEqual(compare(self.data)['ranking'][0], 'baseline')
        for priority in ['ease', 'bom']:
            self.data['priority'] = priority
            self.assertEqual(compare(self.data)['ranking'][0], 'one length')

    def test_missing_values(self):
        del self.data['catalog']['M3x8']['price']
        report = compare(self.data)
        self.assertFalse(report['ranking'])
        self.assertIsNone(report['results']['one length']['savings'])
        self.data['priority'] = 'ease'
        self.assertNotIn('batch_cost', compare(self.data)['ranked_by'])
        self.data['budget'] = 5
        self.assertEqual(compare(self.data)['ranking'], ['one length'])
        self.data['baseline']['operations']['fasten']['fee'] = None
        self.assertFalse(compare(self.data)['ranking'])

    def test_shared_process_and_last_operation(self):
        self.data['priority'] = 'ease'
        ops = self.data['baseline']['operations']
        ops['drill A'] = dict(ops['fasten'], process='drilling')
        ops['drill B'] = dict(ops['fasten'], process='drilling')
        self.data['options'] = {
            'faster': {'operations': {'drill A': None, 'sort': None}},
            'pre-drilled': {'operations': {'drill A': None, 'drill B': None,
                'inspect': dict(ops['sort'], unit_min=10)}},
        }
        report = compare(self.data)
        self.assertEqual(report['ranking'][0], 'pre-drilled')
        self.assertEqual(report['results']['faster']['removed_processes'], [])
        self.assertEqual(report['results']['pre-drilled']['removed_processes'], ['drilling'])
        self.data['priority'] = 'cost'
        self.assertEqual(compare(self.data)['ranking'][0], 'faster')

    def test_process_swap_and_missing_tags(self):
        self.data['priority'] = 'ease'
        row = compare(self.data)['results']['rivet']
        self.assertEqual(row['added_processes'], ['riveting'])
        self.assertEqual(row['removed_processes'], ['screw assembly'])
        del self.data['baseline']['operations']['sort']['process']
        report = compare(self.data)
        self.assertEqual(report['ranked_by'][0], 'special_steps')
        self.assertNotIn('removed_processes', report['results']['one length'])

    def test_constraints(self):
        self.data['baseline']['blocked_by'] = ['unverified clearance']
        self.assertFalse(compare(self.data)['ranking'])
        self.data['options']['one length']['blocked_by'] = []
        self.assertEqual(compare(self.data)['ranking'], ['one length'])

    def test_bad_inputs(self):
        with self.assertRaises(ValueError):
            distinct([('id', 1), ('id', 2)])
        for count in [0, -1, True, Decimal('1.5')]:
            with self.assertRaises(ValueError):
                compare({**self.data, 'units': count})
        self.data['catalog']['M3x8']['pack'] = 0
        with self.assertRaises(ValueError):
            compare(self.data)
